import { Router, type Request, type RequestHandler, type Response } from "express";

import { BROWSER_CALL_TOKEN_TTL_SECONDS } from "../../../constants/app.js";
import type { TelephonyConfig } from "../../../interfaces/app-config.interface.js";
import { authorize } from "../../../middleware/auth.middleware.js";
import { methodNotAllowed } from "../../../middleware/http-semantics.middleware.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { AppError } from "../../../utils/app-error.js";
import { logger } from "../../../utils/logger.js";
import { browserCallIdentity, createVoiceAccessToken } from "./voice-access-token.js";

/**
 * /api/v1/telephony/browser-calls: DEVELOPMENT ONLY (not mounted in production), staff and admins.
 *
 *   POST /token → a Twilio Voice access token (10 min, outgoing to our TwiML App only) for the
 *                 dashboard's "Test call" button (Twilio Voice JS SDK, browser microphone).
 *
 * Never reachable through the public tunnel (not in the tunnel guard's allow-list): the dashboard
 * fetches it on localhost; the SDK itself talks only to Twilio, and Twilio calls our public webhook.
 */
export function createBrowserCallRouter(telephony: TelephonyConfig, authenticate: RequestHandler, now: () => number = Date.now): Router {
  const router = Router();
  router.use(authenticate);

  router
    .route("/token")
    .post(authorize("staff", "admin"), (req: Request, res: Response) => {
      const { twilio, voiceSdk } = telephony;
      if (twilio === null || voiceSdk === null) {
        throw AppError.serviceUnavailable("Browser test calls are not set up (TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_TWIML_APP_SID)");
      }
      const auth = req.auth;
      if (auth === undefined) throw AppError.unauthorized();
      const issued = createVoiceAccessToken({
        accountSid: twilio.accountSid,
        voiceSdk,
        identity: browserCallIdentity(auth.id),
        ttlSeconds: BROWSER_CALL_TOKEN_TTL_SECONDS,
        nowSeconds: Math.floor(now() / 1000),
      });
      // The identity is a pseudonym; the token itself is never logged.
      logger.info("Browser test call token issued", { identity: issued.identity, expiresAt: issued.expiresAt.toISOString() });
      res.setHeader("Cache-Control", "no-store");
      sendSuccess(
        res,
        { token: issued.token, identity: issued.identity, expiresAt: issued.expiresAt.toISOString(), ttlSeconds: BROWSER_CALL_TOKEN_TTL_SECONDS },
        { message: "Browser call token issued" },
      );
    })
    .all(methodNotAllowed(["POST"]));

  return router;
}
