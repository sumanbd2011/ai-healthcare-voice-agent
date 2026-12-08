import { randomBytes } from "node:crypto";

import { Router, type Request, type RequestHandler, type Response } from "express";

import { HTTP_STATUS } from "../../../constants/http-status.js";
import type { TelephonyConfig } from "../../../interfaces/app-config.interface.js";
import { authorize } from "../../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../../middleware/http-semantics.middleware.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { AppError } from "../../../utils/app-error.js";
import { logger } from "../../../utils/logger.js";
import { browserCallIdentity } from "../browser-call/voice-access-token.js";
import type { CallService } from "../call.service.js";
import { VOICE_TEST_MEDIA_PATH, VOICE_TEST_ROLES } from "./voice-test.constants.js";

/**
 * /api/v1/telephony/voice-test: DEVELOPMENT ONLY (not mounted in production), staff and admins.
 *
 *   POST /calls → plays Twilio's incoming-call webhook for the dashboard's local voice test: the
 *                 call goes through the same `CallService` as a phone call (stored, broadcast on
 *                 calls.live) and the answer carries what Twilio would read from our TwiML: the
 *                 call ID and the one-time stream token for the Media Stream's `start`.
 *
 * Never reachable through the public tunnel (not in the tunnel guard's allow-list).
 */
export function createVoiceTestRouter(
  telephony: TelephonyConfig,
  calls: Pick<CallService, "acceptIncomingCall">,
  authenticate: RequestHandler,
): Router {
  const router = Router();
  router.use(authenticate);

  router
    .route("/calls")
    .post(authorize(...VOICE_TEST_ROLES), async (req: Request, res: Response) => {
      const twilio = telephony.twilio;
      if (twilio === null) throw AppError.serviceUnavailable("Telephony is not configured");
      const auth = req.auth;
      if (auth === undefined) throw AppError.unauthorized();
      const callSid = `CA${randomBytes(16).toString("hex")}`;
      const { call, streamToken } = await calls.acceptIncomingCall({
        AccountSid: twilio.accountSid,
        CallSid: callSid,
        CallStatus: "ringing",
        Direction: "inbound",
        // A browser "client", like the Voice SDK's test call: a pseudonym, never the user ID.
        From: `client:${browserCallIdentity(auth.id)}`,
        To: "",
      });
      // The stream token is a one-time credential: never logged.
      logger.info("Local voice test call created", { callId: call.id, callSid });
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(
        res,
        {
          callId: call.id,
          callSid,
          accountSid: twilio.accountSid,
          streamToken,
          mediaPath: VOICE_TEST_MEDIA_PATH,
        },
        { statusCode: HTTP_STATUS.CREATED, message: "Local voice test call created" },
      );
    })
    .all(methodNotAllowed(["POST"]));

  return router;
}
