import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer, type RawData, type WebSocket } from "ws";

import { TWILIO_MEDIA_PATH } from "../../../constants/app.js";
import { ERROR_CODES } from "../../../constants/error-codes.js";
import type { TelephonyConfig, TwilioConfig } from "../../../interfaces/app-config.interface.js";
import { readHeader } from "../../../interfaces/auth.interface.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "../../../middleware/request-context.middleware.js";
import { AppError, isAppError } from "../../../utils/app-error.js";
import { isTimeoutError, withTimeout } from "../../../utils/async.js";
import { logger } from "../../../utils/logger.js";
import { runWithRequestContext } from "../../../utils/request-context.js";
import { CLOSE_CODES } from "../../realtime/realtime.constants.js";
import { rejectUpgrade, serviceUnavailable } from "../../realtime/realtime.server.js";
import type { MediaStreamCallbacks } from "../call.service.js";
import { checkTwilioSignature } from "../twilio-signature.js";
import { TWILIO_SIGNATURE_HEADER } from "../twilio-signature.verifier.js";
import {
  MediaStreamSession,
  type MediaStreamEndReason,
  type MediaStreamHandler,
  type MediaStreamHandlerFactory,
} from "./media-stream-session.js";
import {
  MEDIA_HANDLER_END_TIMEOUT_MS,
  MEDIA_IDLE_TIMEOUT_MS,
  MEDIA_MAX_BUFFERED_BYTES,
  MEDIA_MAX_MESSAGE_BYTES,
  MEDIA_MAX_PROTOCOL_VIOLATIONS,
  MEDIA_SHUTDOWN_TIMEOUT_MS,
  MEDIA_START_TIMEOUT_MS,
} from "./twilio-media.constants.js";
import {
  eventNameSchema,
  TWILIO_MEDIA_EVENTS,
  twilioMediaEventSchema,
  type StartEvent,
  type TwilioMediaEvent,
} from "./twilio-media.schemas.js";

export interface TwilioMediaServer {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Open Media Stream sockets (started or not). */
  readonly openStreams: number;
  /** Graceful shutdown: refuse upgrades, close every stream with 1001, record each call's end. */
  close(timeoutMs?: number): Promise<void>;
}

/**
 * Decides whether an upgrade may become a Media Stream. Refuse by throwing an `AppError` (sent as
 * the HTTP answer). Runs after the path and shutdown checks and before the capacity check.
 */
export type MediaUpgradeAuthorizer = (req: IncomingMessage) => void | Promise<void>;

export interface TwilioMediaServerOptions {
  calls: MediaStreamCallbacks;
  /** Default: Twilio's `/ws/v1/twilio/media`. */
  path?: string;
  /**
   * Default: Twilio's rules (no Origin, `X-Twilio-Signature` over the public wss URL). The dev-only
   * local voice test (step 5.1) plugs in a one-time ticket instead; everything after the upgrade
   * (the protocol, `start` with the stream token, the call's state, the audio handler) is shared.
   */
  authorizeUpgrade?: MediaUpgradeAuthorizer;
  /** Who consumes the audio of an accepted stream (Phase 5: speech-to-text). Default: nobody. */
  handlerFactory?: MediaStreamHandlerFactory;
  startTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** How long the end of a stream waits for the handler's `onEnd` (MEDIA_HANDLER_END_TIMEOUT_MS). */
  handlerEndTimeoutMs?: number;
  maxBufferedBytes?: number;
}

type StreamState = "awaiting-start" | "attaching" | "streaming" | "stopped" | "refused";

interface StreamConnection {
  readonly socket: WebSocket;
  readonly requestId: string;
  state: StreamState;
  connectedSeen: boolean;
  violations: number;
  ignoredEvents: number;
  session?: MediaStreamSession;
  handler?: MediaStreamHandler;
  endReason?: MediaStreamEndReason;
  /** Messages are handled one after another, in order (start must finish before media counts). */
  queue: Promise<void>;
  /** Resolves when the socket has closed and the call's end has been recorded. */
  readonly done: Promise<void>;
}

/** wss://PUBLIC_HOST (or ws:// for a plain-http development URL): what Twilio connects to and signs. */
function publicWebSocketBase(publicBaseUrl: string): string {
  return publicBaseUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
}

/** Twilio's upgrade rules: no browser Origin (403), then `X-Twilio-Signature` over the PUBLIC wss URL (401). */
export function twilioUpgradeAuthorizer(telephony: TelephonyConfig, twilio: TwilioConfig): MediaUpgradeAuthorizer {
  const publicBase = publicWebSocketBase(telephony.publicBaseUrl);
  return (req) => {
    // Twilio is not a browser and sends no Origin. A page on some website must never stream here.
    if (req.headers.origin !== undefined) throw AppError.forbidden("Media Streams do not accept browser connections");
    const check = checkTwilioSignature(twilio.authToken, readHeader(req, TWILIO_SIGNATURE_HEADER), `${publicBase}${req.url ?? ""}`, [], {
      websocket: true,
    });
    if (!check.valid) {
      logger.warn("Media Stream signature rejected", { reason: check.reason });
      throw AppError.invalidSignature();
    }
    // Which URL spelling Twilio signed is not documented for WebSockets: log it (step 4.5 checks).
    logger.info("Media Stream signature verified", { signedUrl: check.matchedUrl });
  };
}

/**
 * Twilio Media Streams at `/ws/v1/twilio/media` (noServer mode, same port as the API).
 *
 * At the upgrade (HTTP errors, never accept-then-close): path → shutting down (503) → no browser
 * Origin (403) → X-Twilio-Signature over the PUBLIC wss URL (401) → capacity (503).
 * After it: `start` must carry the one-time `streamToken` + `callId` from our TwiML, or the
 * stream is closed with 1008. Twilio's signature has no timestamp, so a replayed handshake is
 * possible; the token (single use, 2 minutes) is what makes a replay useless.
 *
 * Audio and phone numbers are never logged: only IDs and counters.
 */
export function createTwilioMediaServer(
  telephony: TelephonyConfig,
  twilio: TwilioConfig,
  {
    calls,
    path = TWILIO_MEDIA_PATH,
    authorizeUpgrade: authorize = twilioUpgradeAuthorizer(telephony, twilio),
    handlerFactory,
    startTimeoutMs = MEDIA_START_TIMEOUT_MS,
    idleTimeoutMs = MEDIA_IDLE_TIMEOUT_MS,
    handlerEndTimeoutMs = MEDIA_HANDLER_END_TIMEOUT_MS,
    maxBufferedBytes = MEDIA_MAX_BUFFERED_BYTES,
  }: TwilioMediaServerOptions,
): TwilioMediaServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MEDIA_MAX_MESSAGE_BYTES, clientTracking: false });
  const connections = new Set<StreamConnection>();
  let pendingUpgrades = 0;
  let shuttingDown = false;
  let closePromise: Promise<void> | undefined;

  async function authorizeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, requestId: string): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== path) {
      rejectUpgrade(socket, AppError.notFound(`No WebSocket endpoint at ${pathname}`, ERROR_CODES.ROUTE_NOT_FOUND), requestId);
      return;
    }
    if (shuttingDown) {
      rejectUpgrade(socket, serviceUnavailable("Server is shutting down"), requestId);
      return;
    }
    pendingUpgrades += 1;
    try {
      await authorize(req);
      if (socket.destroyed) return; // the client gave up while we were checking
      if (shuttingDown) {
        rejectUpgrade(socket, serviceUnavailable("Server is shutting down"), requestId);
        return;
      }
      // Upgrades still being authorized count too, so a burst cannot overshoot the limit.
      if (connections.size + pendingUpgrades > telephony.maxMediaStreams) {
        rejectUpgrade(socket, serviceUnavailable("Too many concurrent Media Streams; retry later"), requestId);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, requestId));
    } catch (error: unknown) {
      if (isAppError(error) && error.isOperational) {
        rejectUpgrade(socket, error, requestId);
      } else {
        logger.error("Media Stream upgrade failed", { error: error instanceof Error ? error.name : "unknown" });
        rejectUpgrade(socket, AppError.internal(error), requestId);
      }
    } finally {
      pendingUpgrades -= 1;
    }
  }

  function onConnection(socket: WebSocket, requestId: string): void {
    let markDone: () => void = () => undefined;
    const connection: StreamConnection = {
      done: new Promise<void>((resolve) => {
        markDone = resolve;
      }),
      socket,
      requestId,
      state: "awaiting-start",
      connectedSeen: false,
      violations: 0,
      ignoredEvents: 0,
      queue: Promise.resolve(),
    };
    connections.add(connection);

    const startTimer = setTimeout(() => {
      if (connection.state !== "awaiting-start") return;
      logger.warn("Media Stream sent no start message; closing", { requestId });
      connection.state = "refused";
      socket.close(CLOSE_CODES.POLICY_VIOLATION, "No start message");
    }, startTimeoutMs);
    startTimer.unref();

    let idleTimer: NodeJS.Timeout | undefined;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        logger.warn("Media Stream idle; terminating", { requestId, streamSid: connection.session?.streamSid });
        connection.endReason ??= "idle-timeout";
        socket.terminate();
      }, idleTimeoutMs);
      idleTimer.unref();
    };
    resetIdle();

    socket.on("message", (data, isBinary) => {
      resetIdle();
      connection.queue = connection.queue
        .then(() => runWithRequestContext({ requestId, startedAt: performance.now() }, () => handleMessage(connection, data, isBinary)))
        .catch((error: unknown) => {
          logger.error("Media Stream message handling failed", { requestId, error: error instanceof Error ? error.name : "unknown" });
          socket.close(CLOSE_CODES.INTERNAL_ERROR, "Internal server error");
        });
    });
    socket.on("error", (error) => logger.warn("Media Stream socket error", { requestId, error: error.message }));
    socket.once("close", (code) => {
      clearTimeout(startTimer);
      clearTimeout(idleTimer);
      // Wait for in-flight messages (e.g. a start still attaching) before recording the end.
      void connection.queue
        .then(() => finish(connection, code))
        .finally(() => {
          connections.delete(connection);
          markDone();
        });
    });
  }

  function violation(connection: StreamConnection, reason: string): void {
    connection.violations += 1;
    logger.warn("Invalid Media Stream message", {
      requestId: connection.requestId,
      streamSid: connection.session?.streamSid,
      reason,
      violations: connection.violations,
    });
    if (connection.violations >= MEDIA_MAX_PROTOCOL_VIOLATIONS) {
      connection.endReason ??= "protocol-violation";
      connection.socket.close(CLOSE_CODES.POLICY_VIOLATION, "Too many invalid messages");
    }
  }

  async function handleMessage(connection: StreamConnection, data: RawData, isBinary: boolean): Promise<void> {
    if (connection.state === "stopped" || connection.state === "refused") return;
    if (isBinary) return violation(connection, "binary message");

    let json: unknown;
    try {
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      json = JSON.parse(bytes.toString("utf8"));
    } catch {
      return violation(connection, "invalid JSON");
    }
    const name = eventNameSchema.safeParse(json);
    if (!name.success) return violation(connection, "missing event");
    if (!TWILIO_MEDIA_EVENTS.some((event) => event === name.data.event)) {
      // Forward compatibility: Twilio may add event types; they must not end a live call.
      connection.ignoredEvents += 1;
      logger.debug("Unknown Media Stream event ignored", { event: name.data.event });
      return;
    }
    const parsed = twilioMediaEventSchema.safeParse(json);
    if (!parsed.success) {
      // Paths only: the values may be audio or caller data.
      return violation(connection, `invalid ${name.data.event}: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
    }
    await dispatch(connection, parsed.data);
  }

  async function dispatch(connection: StreamConnection, message: TwilioMediaEvent): Promise<void> {
    if (message.event === "connected") {
      if (connection.state !== "awaiting-start" || connection.connectedSeen) return violation(connection, "unexpected connected");
      connection.connectedSeen = true;
      return;
    }
    if (message.event === "start") {
      if (connection.state !== "awaiting-start") return violation(connection, "unexpected start");
      connection.state = "attaching";
      return attach(connection, message);
    }

    const session = connection.session;
    if (connection.state !== "streaming" || session === undefined) return violation(connection, `${message.event} before start`);
    if (message.streamSid !== session.streamSid) return violation(connection, "streamSid does not match the stream");
    session.recordSequence(Number(message.sequenceNumber));

    switch (message.event) {
      case "media": {
        if (message.media.track !== "inbound") return; // <Connect><Stream> only carries the caller
        const frame = Buffer.from(message.media.payload, "base64");
        session.recordAudio(frame.length);
        connection.handler?.onAudio?.(frame, Number(message.media.timestamp));
        return;
      }
      case "mark":
        if (session.recordMarkPlayed(message.mark.name)) connection.handler?.onMark?.(message.mark.name);
        else logger.debug("Media Stream mark we did not send ignored", { streamSid: session.streamSid });
        return;
      case "dtmf":
        session.recordDtmf();
        connection.handler?.onDtmf?.(message.dtmf.digit);
        return;
      case "stop":
        if (message.stop.callSid !== session.callSid) return violation(connection, "stop for another call");
        connection.state = "stopped";
        connection.endReason = "stop";
        connection.socket.close(CLOSE_CODES.NORMAL, "Stream stopped");
        return;
    }
  }

  async function attach(connection: StreamConnection, message: StartEvent): Promise<void> {
    const { start } = message;
    const { callId, streamToken } = start.customParameters;
    const refuse = (reason: string) => {
      logger.warn("Media Stream refused", { requestId: connection.requestId, callSid: start.callSid, streamSid: message.streamSid, reason });
      connection.state = "refused";
      connection.socket.close(CLOSE_CODES.POLICY_VIOLATION, "Stream not authorized");
    };
    if (start.accountSid !== twilio.accountSid) return refuse("other-account");
    if (start.streamSid !== message.streamSid) return refuse("stream-sid-mismatch");
    if (callId === undefined || streamToken === undefined) return refuse("missing-parameters");

    const call = await calls.attachStream({ callSid: start.callSid, callId, streamToken, streamSid: message.streamSid });
    if (call === undefined) return refuse("invalid-stream-token");

    const session = new MediaStreamSession({
      callId: call.id,
      callSid: call.callSid,
      streamSid: message.streamSid,
      socket: connection.socket,
      maxBufferedBytes,
    });
    session.recordSequence(Number(message.sequenceNumber));
    connection.session = session;
    connection.state = "streaming";
    logger.info("Media Stream started", { callId: call.id, callSid: call.callSid, streamSid: session.streamSid, tracks: start.tracks });
    // After "streaming": a handler may answer at once (e.g. a greeting). A consumer that cannot
    // start (a provider bug, a bad setting) must not drop the phone call: the call goes on without it.
    try {
      connection.handler = handlerFactory?.(session);
    } catch (error: unknown) {
      logger.error("Media Stream audio consumer could not start", { callId: call.id, error: error instanceof Error ? error.name : "unknown" });
    }
  }

  async function finish(connection: StreamConnection, closeCode: number): Promise<void> {
    const session = connection.session;
    if (session === undefined) {
      logger.info("Media Stream closed before it started", { requestId: connection.requestId, closeCode, state: connection.state });
      return;
    }
    const reason = connection.endReason ?? "socket-closed";
    // The consumers finish first (speech-to-text: the last utterance, stored), so that whoever sees
    // the call end (calls.live) can read the whole transcript. Bounded: the end is always recorded.
    try {
      const ended = connection.handler?.onEnd?.(reason);
      if (ended !== undefined) await withTimeout(ended, handlerEndTimeoutMs);
    } catch (error: unknown) {
      if (isTimeoutError(error)) logger.warn("Media Stream handler still finishing; recording the call's end", { streamSid: session.streamSid, waitedMs: handlerEndTimeoutMs });
      else logger.error("Media Stream handler failed at the end of a stream", { streamSid: session.streamSid, error: error instanceof Error ? error.name : "unknown" });
    }
    try {
      await calls.detachStream(session.callSid, { mediaFrames: session.stats.mediaFrames, mediaBytes: session.stats.mediaBytes });
    } catch (error: unknown) {
      // Error names only: driver messages may contain data (DatabaseQueryError is already safe).
      logger.error("Could not record the end of a Media Stream", { callSid: session.callSid, error: error instanceof Error ? error.name : "unknown" });
    }
    logger.info("Media Stream ended", {
      callId: session.callId,
      callSid: session.callSid,
      streamSid: session.streamSid,
      reason,
      closeCode,
      audioSeconds: session.audioSeconds,
      ...session.stats,
      ignoredEvents: connection.ignoredEvents,
      violations: connection.violations,
    });
  }

  async function shutdown(timeoutMs: number): Promise<void> {
    shuttingDown = true;
    const open = [...connections];
    if (open.length > 0) logger.info("Closing Media Streams", { count: open.length });
    for (const connection of open) {
      connection.endReason ??= "server-shutdown";
      connection.socket.close(CLOSE_CODES.GOING_AWAY, "Server shutting down");
    }
    const allDone = () => Promise.all(open.map((connection) => connection.done));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const result = await Promise.race([allDone(), timedOut]);
    clearTimeout(timer);
    if (result === "timeout") {
      logger.warn("Media Stream close handshake timed out; terminating", { count: connections.size });
      for (const connection of connections) connection.socket.terminate();
      await allDone();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  return {
    handleUpgrade(req, socket, head) {
      socket.on("error", (error) => logger.debug("Socket error during Media Stream upgrade", { error: error.message }));
      const requestId = resolveRequestId(readHeader(req, REQUEST_ID_HEADER));
      runWithRequestContext({ requestId, startedAt: performance.now() }, () => {
        void authorizeUpgrade(req, socket, head, requestId);
      });
    },
    get openStreams() {
      return connections.size;
    },
    close(timeoutMs = MEDIA_SHUTDOWN_TIMEOUT_MS) {
      closePromise ??= shutdown(timeoutMs);
      return closePromise;
    },
  };
}
