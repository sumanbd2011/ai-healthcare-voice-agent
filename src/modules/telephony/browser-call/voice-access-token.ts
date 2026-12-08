import { createHash, createHmac } from "node:crypto";

import type { VoiceSdkConfig } from "../../../interfaces/app-config.interface.js";

/**
 * A Twilio Access Token with one Voice grant, for the Voice JS SDK in the browser: the same JWT
 * twilio-node's `AccessToken` + `VoiceGrant` build (HS256, signed with the API key secret), made
 * here with node:crypto instead of adding the whole `twilio` package.
 *
 *   header  { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" }
 *   payload { jti: "<SK…>-<now>", iss: "<SK…>", sub: "<AC…>", iat, exp,
 *             grants: { identity, voice: { outgoing: { application_sid: "<AP…>" } } } }
 *
 * No `nbf` (twilio-node adds one only when asked): if this machine's clock runs a little ahead of
 * Twilio's, a fresh token would otherwise be refused as "not yet valid".
 *
 * OUTGOING only: the browser can place a call to our TwiML App and nothing else (no incoming,
 * no other app). https://www.twilio.com/docs/iam/access-tokens
 */
export interface VoiceAccessTokenInput {
  accountSid: string;
  voiceSdk: VoiceSdkConfig;
  identity: string;
  ttlSeconds: number;
  /** Seconds since the epoch (injectable for tests). */
  nowSeconds: number;
}

export interface VoiceAccessToken {
  token: string;
  identity: string;
  expiresAt: Date;
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export function createVoiceAccessToken({ accountSid, voiceSdk, identity, ttlSeconds, nowSeconds }: VoiceAccessTokenInput): VoiceAccessToken {
  const header = { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${voiceSdk.apiKeySid}-${nowSeconds}`,
    iss: voiceSdk.apiKeySid,
    sub: accountSid,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
    grants: { identity, voice: { outgoing: { application_sid: voiceSdk.twimlAppSid } } },
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = createHmac("sha256", voiceSdk.apiKeySecret).update(signingInput).digest("base64url");
  return { token: `${signingInput}.${signature}`, identity, expiresAt: new Date((nowSeconds + ttlSeconds) * 1000) };
}

/**
 * The Twilio Client identity for a staff member's test calls: a pseudonym, so the user ID never
 * reaches Twilio. Voice identities allow only letters, digits and "_" (≤ 121 characters).
 * The call then arrives at our webhook as From = "client:test_…" (masked as "client:***").
 */
export function browserCallIdentity(userId: string): string {
  return `test_${createHash("sha256").update(`browser-call:${userId}`).digest("hex").slice(0, 20)}`;
}
