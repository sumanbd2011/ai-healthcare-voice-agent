import { randomBytes } from "node:crypto";

import { twilioSignature } from "../twilio-signature.js";
import type { TwilioCallStatus } from "../twilio.schemas.js";

/** A fictional Twilio SID: prefix + 32 lowercase hex characters (CallSid "CA…", StreamSid "MZ…"). */
export function fakeSid(prefix: "CA" | "MZ" | "AC" | "AP"): string {
  return `${prefix}${randomBytes(16).toString("hex")}`;
}

export interface TwilioWebhookSimulatorOptions {
  /** Where requests are actually sent, e.g. http://127.0.0.1:3000 (what ngrok forwards to). */
  targetBaseUrl: string;
  /** The URL Twilio would call and sign, e.g. https://clinic-dev.ngrok-free.app (PUBLIC_BASE_URL). */
  publicBaseUrl: string;
  accountSid: string;
  authToken: string;
}

export interface SimulatedCall {
  callSid: string;
  /** Fictional caller number (E.164). */
  from: string;
  /** The clinic's (fictional) Twilio number. */
  to: string;
}

export interface SimulatorResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * A stand-in for Twilio's webhook sender. It builds requests the way Twilio does:
 *  - form-urlencoded parameters with Twilio's names (AccountSid, CallSid, CallStatus, From, To, …);
 *  - X-Twilio-Signature = HMAC-SHA1(AuthToken, PUBLIC URL + sorted params), Base64;
 *  - sent to `targetBaseUrl` with the X-Forwarded-* headers a tunnel like ngrok adds, so the server
 *    sees a local URL while the signature covers the public one (the proxy case).
 * Only fictional numbers and SIDs: nothing here talks to Twilio.
 */
export class TwilioWebhookSimulator {
  private readonly options: TwilioWebhookSimulatorOptions;

  constructor(options: TwilioWebhookSimulatorOptions) {
    this.options = options;
  }

  /** Signs `params` for PUBLIC_BASE_URL + path and POSTs them to the target. */
  async post(path: string, params: Readonly<Record<string, string>>, { signatureOverride }: { signatureOverride?: string } = {}): Promise<SimulatorResponse> {
    const publicUrl = `${this.options.publicBaseUrl}${path}`;
    const pairs = Object.entries(params);
    const publicOrigin = new URL(this.options.publicBaseUrl);
    const response = await fetch(`${this.options.targetBaseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signatureOverride ?? twilioSignature(this.options.authToken, publicUrl, pairs),
        "User-Agent": "TwilioProxy/1.1 (simulated)",
        "X-Forwarded-Proto": publicOrigin.protocol.replace(":", ""),
        "X-Forwarded-Host": publicOrigin.host,
      },
      body: new URLSearchParams(pairs).toString(),
    });
    return { status: response.status, contentType: response.headers.get("content-type") ?? "", body: await response.text() };
  }

  /** The parameters of Twilio's voice webhook for an incoming call. */
  incomingCallParams(call: SimulatedCall, status: TwilioCallStatus = "ringing"): Record<string, string> {
    return {
      AccountSid: this.options.accountSid,
      ApiVersion: "2010-04-01",
      CallSid: call.callSid,
      CallStatus: status,
      Called: call.to,
      Caller: call.from,
      Direction: "inbound",
      From: call.from,
      FromCountry: "US",
      To: call.to,
      ToCountry: "US",
    };
  }

  /**
   * The voice webhook for a BROWSER call: the Voice JS SDK calls our TwiML App, and Twilio asks
   * the App's Voice URL (our /voice) with From = "client:<identity>" and no "To".
   */
  browserCallParams(callSid: string, identity: string, applicationSid: string): Record<string, string> {
    return {
      AccountSid: this.options.accountSid,
      ApiVersion: "2010-04-01",
      ApplicationSid: applicationSid,
      CallSid: callSid,
      CallStatus: "ringing",
      Caller: `client:${identity}`,
      Direction: "inbound",
      From: `client:${identity}`,
    };
  }

  /** POST /voice: Twilio asks what to do with a new call; the answer is TwiML. */
  incomingCall(call: SimulatedCall, path: string): Promise<SimulatorResponse> {
    return this.post(path, this.incomingCallParams(call));
  }

  /** POST /status: a status callback (CallDuration on the final one). */
  statusChanged(call: SimulatedCall, path: string, status: TwilioCallStatus, durationSeconds?: number): Promise<SimulatorResponse> {
    return this.post(path, {
      ...this.incomingCallParams(call, status),
      CallbackSource: "call-progress-events",
      Timestamp: new Date().toUTCString(),
      ...(durationSeconds === undefined ? {} : { CallDuration: String(durationSeconds) }),
    });
  }
}
