import type { AppConfig } from "../../interfaces/app-config.interface.js";
import type { AuthenticatedUser, Role } from "../../interfaces/auth.interface.js";

/**
 * Decides whether `user` may subscribe to `channel` with the generic `subscribe` message.
 * Every subscription goes through one of these; there is no "subscribe to anything" path.
 */
export type ChannelAuthorizer = (user: AuthenticatedUser, channel: string) => boolean | Promise<boolean>;

/**
 * Prefixes owned by feature modules. Their channels are joined only through the
 * feature's own message (e.g. `chat.join`, which checks room membership), never `subscribe`.
 */
export const RESERVED_CHANNEL_PREFIXES = ["chat.", "presence.", "calls."] as const;

/** Live phone calls (masked numbers): staff and admins only, in every environment. */
export const CALLS_LIVE_CHANNEL = "calls.live";

const CALLS_LIVE_ROLES: readonly Role[] = ["staff", "admin"];

/** One call's live transcript (interim + final segments; PHI): the same staff/admin rule as `calls.live`. */
export const transcriptChannel = (callId: string): string => `calls.transcript.${callId.toLowerCase()}`;
const TRANSCRIPT_CHANNEL = /^calls\.transcript\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Called after the role check for `calls.transcript.<callId>`: records the access (transcripts are
 * PHI, audited like a REST read) and says whether the call exists. Throws when it cannot record.
 */
export type TranscriptSubscribeAudit = (callId: string, user: AuthenticatedUser) => Promise<boolean>;

export interface ChannelAuthorizerOptions {
  /** Without it, transcript channels are refused (fail closed: no audit, no PHI). */
  auditTranscriptSubscribe?: TranscriptSubscribeAudit;
}

/** Secure default: nothing may be subscribed to. */
export const denyAllChannels: ChannelAuthorizer = () => false;

/**
 * Real channels have their own rule (`calls.live`, `calls.transcript.<callId>`: staff/admin; a
 * transcript subscription is also audited first, and refused for an unknown call). Free-form demo
 * channels ("calls", "alerts", ...) are a development convenience only: allowed outside production,
 * and never for reserved prefixes. Production denies everything else.
 */
export function createChannelAuthorizer(appConfig: AppConfig, { auditTranscriptSubscribe }: ChannelAuthorizerOptions = {}): ChannelAuthorizer {
  const isCallStaff = (user: AuthenticatedUser) => user.roles.some((role) => CALLS_LIVE_ROLES.includes(role));
  return (user, channel) => {
    if (channel === CALLS_LIVE_CHANNEL) return isCallStaff(user);
    if (TRANSCRIPT_CHANNEL.test(channel)) {
      if (!isCallStaff(user) || auditTranscriptSubscribe === undefined) return false;
      return auditTranscriptSubscribe(channel.slice("calls.transcript.".length), user);
    }
    return !appConfig.isProduction && !RESERVED_CHANNEL_PREFIXES.some((prefix) => channel.startsWith(prefix));
  };
}
