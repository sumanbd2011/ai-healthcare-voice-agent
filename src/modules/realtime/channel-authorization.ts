import type { AppConfig } from "../../interfaces/app-config.interface.js";
import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";

/**
 * Decides whether `user` may subscribe to `channel` with the generic `subscribe` message.
 * Every subscription goes through one of these; there is no "subscribe to anything" path.
 */
export type ChannelAuthorizer = (user: AuthenticatedUser, channel: string) => boolean | Promise<boolean>;

/**
 * Prefixes owned by feature modules. Their channels are joined only through the
 * feature's own message (e.g. `chat.join`, which checks room membership), never `subscribe`.
 */
export const RESERVED_CHANNEL_PREFIXES = ["chat.", "presence."] as const;

/** Secure default: nothing may be subscribed to. */
export const denyAllChannels: ChannelAuthorizer = () => false;

/**
 * Free-form demo channels ("calls", "alerts", ...) are a development convenience only:
 * allowed outside production, and never for reserved prefixes. Production denies them
 * all until a real per-channel rule exists.
 */
export function createChannelAuthorizer(appConfig: AppConfig): ChannelAuthorizer {
  return (_user, channel) =>
    !appConfig.isProduction && !RESERVED_CHANNEL_PREFIXES.some((prefix) => channel.startsWith(prefix));
}
