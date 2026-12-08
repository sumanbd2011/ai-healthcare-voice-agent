import type { IncomingMessage } from "node:http";

import type { AppConfig } from "../../../interfaces/app-config.interface.js";
import { AppError } from "../../../utils/app-error.js";
import { logger } from "../../../utils/logger.js";
import type { RealtimeTicketStore } from "../../realtime/realtime-ticket.store.js";
import { isSameOrigin } from "../../realtime/realtime.server.js";
import type { MediaUpgradeAuthorizer } from "../media/twilio-media.server.js";
import { VOICE_TEST_ROLES } from "./voice-test.constants.js";

/**
 * Who may open the local voice test's Media Stream (instead of Twilio's signature):
 *   a page from our CORS list or this server itself (403; a browser always sends Origin),
 *   then exactly one one-time realtime ticket `?ticket=` (401; consumed here, never logged),
 *   issued to staff or an admin (403).
 * The stream's `start` must still carry the call's one-time stream token, like Twilio's.
 */
export function voiceTestUpgradeAuthorizer(appConfig: AppConfig, tickets: RealtimeTicketStore): MediaUpgradeAuthorizer {
  const allowedOrigins = new Set(appConfig.cors.origins);
  return async (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin) && !isSameOrigin(origin, req.headers.host)) {
      throw AppError.forbidden("Origin not allowed");
    }
    const given = new URL(req.url ?? "/", "http://localhost").searchParams.getAll("ticket");
    if (given.length !== 1) throw AppError.unauthorized("Send exactly one ticket");
    const user = await tickets.consume(given[0] ?? "");
    if (user === null) throw AppError.unauthorized("Invalid, expired or already used ticket");
    if (!user.roles.some((role) => VOICE_TEST_ROLES.includes(role))) {
      throw AppError.forbidden("Local voice tests are for staff and admins");
    }
    logger.info("Local voice test stream authorized", { userId: user.id });
  };
}
