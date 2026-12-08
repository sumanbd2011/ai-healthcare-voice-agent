import { randomUUID } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer, type RawData, type WebSocket } from "ws";

import { REALTIME_PATH } from "../../constants/app.js";
import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import type { AppDependencies } from "../../dependencies.js";
import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { readHeader, type AuthenticatedUser } from "../../interfaces/auth.interface.js";
import { REQUEST_ID_HEADER, resolveRequestId } from "../../middleware/request-context.middleware.js";
import { buildErrorResponse } from "../../utils/api-response.js";
import { AppError, isAppError } from "../../utils/app-error.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { logger } from "../../utils/logger.js";
import { runWithRequestContext } from "../../utils/request-context.js";
import { createChannelAuthorizer } from "./channel-authorization.js";
import type { MessageRouter } from "./message-router.js";
import { createDefaultMessageRouter } from "./realtime-handlers.js";
import { RealtimeConnection } from "./realtime-connection.js";
import { CLOSE_CODES, REALTIME_PROTOCOL_VERSION, REALTIME_SHUTDOWN_TIMEOUT_MS } from "./realtime.constants.js";
import type { ServerMessage } from "./realtime.schemas.js";

export interface RealtimeServer {
  /** Listens for HTTP "upgrade" requests on an existing HTTP server. */
  attach(server: Server): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Graceful shutdown: refuse new upgrades, close every socket with 1001, wait (bounded). */
  close(timeoutMs?: number): Promise<void>;
}

export interface RealtimeServerOptions {
  /**
   * The message handlers. Defaults to the Day 5 handlers (ping, echo, subscribe, ...);
   * src/server.ts passes the full router including chat. Tests inject their own.
   */
  router?: MessageRouter;
}

/** Same-origin pages are not cross-site: their Origin host equals the Host they connect to. */
export function isSameOrigin(origin: string, host: string | undefined): boolean {
  if (host === undefined) return false;
  try {
    return new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}

function errorMessage(error: AppError, id?: string): ServerMessage {
  return {
    type: "error",
    ...(id === undefined ? {} : { id }),
    payload: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
  };
}

/**
 * Rejects an upgrade with a normal HTTP response (status + JSON error body, same shape
 * as the REST API), then closes the TCP socket. The WebSocket is never created.
 */
export function rejectUpgrade(socket: Duplex, error: AppError, requestId: string): void {
  logger.warn("WebSocket upgrade rejected", { statusCode: error.statusCode, code: error.code, reason: error.message });
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = JSON.stringify(
    buildErrorResponse(error.message, { code: error.code, ...(error.details ? { details: error.details } : {}), requestId }),
  );
  const headers: Record<string, string | number> = {
    Connection: "close",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    [REQUEST_ID_HEADER]: requestId,
    ...error.headers,
  };
  const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${error.statusCode} ${STATUS_CODES[error.statusCode] ?? ""}\r\n${head.join("\r\n")}\r\n\r\n${body}`);
}

/**
 * The WebSocket endpoint (`/ws/v1/realtime`), attached to the HTTP server that Express
 * already uses, so one port serves both. Every check (path, origin, capacity,
 * authentication) runs during the HTTP upgrade, before a WebSocket exists.
 */
export function createRealtimeServer(
  appConfig: AppConfig,
  deps: Pick<AppDependencies, "authProvider" | "connectionManager" | "realtimeTicketStore">,
  { router = createDefaultMessageRouter({ authorizeChannel: createChannelAuthorizer(appConfig) }) }: RealtimeServerOptions = {},
): RealtimeServer {
  const settings = appConfig.realtime;
  const manager = deps.connectionManager;
  const allowedOrigins = new Set(appConfig.cors.origins);

  // noServer: we decide which upgrades reach `ws`. maxPayload makes `ws` close oversized
  // messages with 1009 before they are buffered. Compression stays off (ws default):
  // it costs CPU per message and enables "zip bomb" style memory attacks.
  const wss = new WebSocketServer({ noServer: true, maxPayload: settings.maxMessageBytes, clientTracking: false });

  let pendingUpgrades = 0;
  let shuttingDown = false;
  let closePromise: Promise<void> | undefined;

  // Heartbeat: TCP can't tell us a peer vanished (unplugged cable, sleeping laptop,
  // mobile network switch). Ping everyone each interval; whoever didn't answer the
  // previous ping is terminated.
  const heartbeat = setInterval(() => {
    for (const connection of manager.all()) {
      if (!connection.isAlive) {
        logger.warn("WebSocket heartbeat missed; terminating", { connectionId: connection.id, requestId: connection.requestId });
        connection.terminate();
        continue;
      }
      connection.isAlive = false;
      connection.ping();
    }
  }, settings.heartbeatIntervalMs);
  heartbeat.unref();

  function onConnection(socket: WebSocket, requestId: string, user: AuthenticatedUser): void {
    const connection = new RealtimeConnection({
      id: randomUUID(),
      requestId,
      user,
      socket,
      limits: { maxBufferedBytes: settings.maxBufferedBytes, rateLimit: settings.rateLimit },
    });
    manager.add(connection);
    const logMeta = { connectionId: connection.id, requestId };
    logger.info("WebSocket connected", { ...logMeta, userId: user.id, roles: user.roles, activeConnections: manager.size });

    socket.on("pong", () => connection.markAlive());
    socket.on("message", (data, isBinary) => {
      void handleMessage(connection, data, isBinary);
    });
    socket.on("error", (error) => {
      // e.g. "Max payload size exceeded" (ws then closes with 1009 itself).
      logger.warn("WebSocket error", { ...logMeta, error: error.message });
    });
    socket.once("close", (code) => {
      manager.remove(connection);
      connection.markClosed();
      logger.info("WebSocket disconnected", {
        ...logMeta,
        closeCode: code,
        durationMs: Date.now() - connection.connectedAt.getTime(),
        messagesReceived: connection.messagesReceived,
        messagesSent: connection.messagesSent,
        messagesDropped: connection.messagesDropped,
        protocolViolations: connection.protocolViolations,
        activeConnections: manager.size,
      });
    });

    connection.send({
      type: "welcome",
      payload: {
        connectionId: connection.id,
        requestId,
        user: { id: user.id, roles: user.roles },
        protocolVersion: REALTIME_PROTOCOL_VERSION,
        heartbeatIntervalMs: settings.heartbeatIntervalMs,
        limits: {
          maxMessageBytes: settings.maxMessageBytes,
          maxMessages: settings.rateLimit.maxMessages,
          windowMs: settings.rateLimit.windowMs,
        },
      },
    });
  }

  async function handleMessage(connection: RealtimeConnection, data: RawData, isBinary: boolean): Promise<void> {
    // Each message runs in the connection's request context, so every log line carries its ID.
    await runWithRequestContext({ requestId: connection.requestId, startedAt: performance.now() }, async () => {
      connection.recordIncoming();

      const rate = connection.checkRateLimit();
      if (!rate.allowed) {
        if (rate.abusive) {
          logger.warn("WebSocket message flood; closing", { connectionId: connection.id });
          connection.close(CLOSE_CODES.POLICY_VIOLATION, "Message rate limit exceeded");
        } else if (rate.notify) {
          connection.send(
            errorMessage(
              new AppError({
                message: "Message rate limit exceeded; messages are being dropped",
                statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
                code: ERROR_CODES.TOO_MANY_REQUESTS,
                details: { retryAfterMs: rate.retryAfterMs, ...settings.rateLimit },
              }),
            ),
          );
        }
        return;
      }

      const resolved = router.resolve(data, isBinary);
      if (!resolved.ok) {
        connection.send(errorMessage(resolved.error, resolved.id));
        if (connection.recordViolation()) {
          logger.warn("Too many WebSocket protocol violations; closing", { connectionId: connection.id });
          connection.close(CLOSE_CODES.POLICY_VIOLATION, "Too many invalid messages");
        }
        return;
      }

      try {
        await resolved.run({ connection, manager });
      } catch (error: unknown) {
        if (isAppError(error) && error.isOperational) {
          connection.send(errorMessage(error));
          return;
        }
        logger.error("WebSocket message handler failed", {
          connectionId: connection.id,
          messageType: resolved.type,
          error: getErrorMessage(error),
        });
        connection.send(errorMessage(AppError.internal(error)));
        connection.close(CLOSE_CODES.INTERNAL_ERROR, "Internal server error");
      }
    });
  }

  async function authorizeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, requestId: string): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== REALTIME_PATH) {
      rejectUpgrade(socket, AppError.notFound(`No WebSocket endpoint at ${pathname}`, ERROR_CODES.ROUTE_NOT_FOUND), requestId);
      return;
    }
    if (shuttingDown) {
      rejectUpgrade(socket, serviceUnavailable("Server is shutting down"), requestId);
      return;
    }

    // Browsers always send Origin, and a page on any site can open a WebSocket to us
    // (cookies included). Allow only our CORS origins and pages served by this server
    // itself (e.g. /dev/chat). Non-browser clients (Twilio, server-side SDKs) send no
    // Origin; they are covered by authentication instead.
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin) && !isSameOrigin(origin, req.headers.host)) {
      rejectUpgrade(socket, AppError.forbidden("Origin not allowed"), requestId);
      return;
    }

    // Upgrades still authenticating count too, so a burst can't overshoot the limit.
    if (manager.size + pendingUpgrades >= settings.maxConnections) {
      rejectUpgrade(socket, serviceUnavailable("Too many WebSocket connections; retry later"), requestId);
      return;
    }

    pendingUpgrades += 1;
    try {
      const user = await authenticateUpgrade(req);
      if (user === null) {
        rejectUpgrade(socket, AppError.unauthorized(), requestId);
        return;
      }
      if (socket.destroyed) return; // the client gave up while we were authenticating
      if (shuttingDown) {
        rejectUpgrade(socket, serviceUnavailable("Server is shutting down"), requestId);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, requestId, user));
    } catch (error: unknown) {
      if (isAppError(error) && error.isOperational) {
        rejectUpgrade(socket, error, requestId);
      } else {
        logger.error("WebSocket upgrade failed", { error: getErrorMessage(error) });
        rejectUpgrade(socket, AppError.internal(error), requestId);
      }
    } finally {
      pendingUpgrades -= 1;
    }
  }

  /**
   * Two ways in:
   *  - `?ticket=...` (browsers, which can't set headers on a WebSocket): a one-time ticket
   *    from POST /api/v1/realtime/tickets. Consumed here, so it never works twice.
   *  - headers: the same AuthProvider as the HTTP routes (mock headers in development,
   *    fail-closed in production).
   * The URL is never logged, so the ticket isn't either.
   */
  async function authenticateUpgrade(req: IncomingMessage): Promise<AuthenticatedUser | null> {
    const tickets = new URL(req.url ?? "/", "http://localhost").searchParams.getAll("ticket");
    if (tickets.length === 0) return deps.authProvider.authenticate(req);
    if (tickets.length > 1) throw AppError.unauthorized("Send exactly one ticket");

    const user = await deps.realtimeTicketStore.consume(tickets[0] ?? "");
    if (user === null) throw AppError.unauthorized("Invalid, expired or already used ticket");

    // A ticket presented together with a different identity is suspicious (a leaked
    // ticket?). The ticket is already burned; refuse the connection.
    const headerUser = await deps.authProvider.authenticate(req).catch(() => null);
    if (headerUser !== null && headerUser.id !== user.id) {
      logger.warn("Realtime ticket presented by a different user", { ticketUserId: user.id, headerUserId: headerUser.id });
      throw AppError.unauthorized("Ticket was issued to a different user");
    }
    logger.info("Realtime ticket consumed", { userId: user.id });
    return user;
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Before the handshake completes nothing else listens for socket errors (e.g. ECONNRESET).
    socket.on("error", (error) => logger.debug("Socket error during WebSocket upgrade", { error: error.message }));
    const requestId = resolveRequestId(readHeader(req, REQUEST_ID_HEADER));
    runWithRequestContext({ requestId, startedAt: performance.now() }, () => {
      void authorizeUpgrade(req, socket, head, requestId);
    });
  }

  async function shutdown(timeoutMs: number): Promise<void> {
    shuttingDown = true;
    clearInterval(heartbeat);

    const connections = manager.all();
    if (connections.length > 0) {
      logger.info("Closing WebSocket connections", { count: connections.length });
    }
    for (const connection of connections) {
      connection.close(CLOSE_CODES.GOING_AWAY, "Server shutting down");
    }

    // Wait for clients to answer the close frame, but never longer than timeoutMs.
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const result = await Promise.race([Promise.all(connections.map((c) => c.closed)), timedOut]);
    clearTimeout(timer);

    if (result === "timeout") {
      const remaining = manager.all();
      logger.warn("WebSocket close handshake timed out; terminating", { count: remaining.length });
      for (const connection of remaining) connection.terminate();
      await Promise.all(remaining.map((c) => c.closed));
    }

    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  return {
    attach(server: Server): void {
      server.on("upgrade", handleUpgrade);
    },
    handleUpgrade,
    close(timeoutMs = REALTIME_SHUTDOWN_TIMEOUT_MS): Promise<void> {
      closePromise ??= shutdown(timeoutMs);
      return closePromise;
    },
  };
}

export function serviceUnavailable(message: string): AppError {
  return new AppError({
    message,
    statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
    code: ERROR_CODES.SERVICE_UNAVAILABLE,
    headers: { "Retry-After": "5" },
  });
}
