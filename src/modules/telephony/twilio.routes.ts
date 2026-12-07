import express, { Router, type Request, type RequestHandler, type Response } from "express";
import type { z } from "zod";

import { WEBHOOK_BODY_LIMIT } from "../../constants/app.js";
import type { TelephonyConfig, TwilioConfig } from "../../interfaces/app-config.interface.js";
import { methodNotAllowed } from "../../middleware/http-semantics.middleware.js";
import { toValidationIssues } from "../../middleware/validate-request.middleware.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { parseFormParams } from "./twilio-signature.js";
import { TwilioSignatureVerifier } from "./twilio-signature.verifier.js";
import { TWIML_CONTENT_TYPE } from "./twiml.js";
import { twilioStatusParamsSchema, twilioVoiceParamsSchema, type TwilioStatusParams, type TwilioVoiceParams } from "./twilio.schemas.js";

/** What the Twilio webhooks do once a request is proven to come from Twilio. */
export interface TwilioWebhookHandlers {
  /** POST /voice: a call arrived. Returns the TwiML that tells Twilio what to do. */
  incomingCall(params: TwilioVoiceParams): Promise<string>;
  /** POST /status: the call's status changed (ringing, in-progress, completed, ...). */
  statusChanged(params: TwilioStatusParams): Promise<void>;
}

/**
 * The URL Twilio signed: PUBLIC_BASE_URL + the path and query exactly as received. Behind ngrok
 * the request reaches us as http://localhost:3000/..., but Twilio signed https://NAME.ngrok-free.app/...
 * Host and X-Forwarded-* are NOT used: anyone can send them.
 */
export function publicUrlOf(publicBaseUrl: string, req: Request): string {
  return `${publicBaseUrl}${req.originalUrl}`;
}

/**
 * Proves the request came from Twilio, for this account: form body → signature (401) → AccountSid (403).
 * The parsed parameters are kept on `req.twilioParams` (first value of each name).
 */
function verifyTwilioRequest(telephony: TelephonyConfig, twilio: TwilioConfig): RequestHandler {
  const verifier = new TwilioSignatureVerifier(twilio.authToken);
  return (req, _res, next) => {
    if (req.is("application/x-www-form-urlencoded") !== "application/x-www-form-urlencoded") {
      throw AppError.unsupportedMediaType("Twilio webhooks must be application/x-www-form-urlencoded");
    }
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = verifier.verify({
      provider: "twilio",
      rawBody,
      headers: req.headers,
      url: publicUrlOf(telephony.publicBaseUrl, req),
      contentType: req.get("content-type"),
    });
    if (!result.valid) {
      // The reason is for operators only; the sender just gets 401.
      logger.warn("Twilio signature rejected", { path: req.path, reason: result.reason });
      throw AppError.invalidSignature();
    }
    const params: Record<string, string> = {};
    for (const [name, value] of parseFormParams(rawBody)) params[name] ??= value;
    if (params.AccountSid !== twilio.accountSid) {
      logger.warn("Twilio webhook for another account rejected", { path: req.path });
      throw AppError.forbidden("This webhook belongs to another Twilio account");
    }
    req.twilioParams = params;
    next();
  };
}

function parseParams<Schema extends z.ZodType>(req: Request, schema: Schema): z.output<Schema> {
  const result = schema.safeParse(req.twilioParams ?? {});
  if (!result.success) throw AppError.validation("Twilio webhook parameters failed validation", { issues: toValidationIssues("body", result.error) });
  return result.data;
}

/**
 * /api/v1/telephony/twilio/*, mounted only when Twilio is configured (else 404), BEFORE the global
 * body parsers: the signature covers the parameters exactly as sent, so we parse the raw body ourselves.
 * No user authentication: the signature IS the authentication.
 */
export function createTwilioWebhookRouter(telephony: TelephonyConfig, twilio: TwilioConfig, handlers: TwilioWebhookHandlers): Router {
  const router = Router();
  const verified = [express.raw({ type: "application/x-www-form-urlencoded", limit: WEBHOOK_BODY_LIMIT }), verifyTwilioRequest(telephony, twilio)];

  router
    .route("/voice")
    .post(...verified, async (req: Request, res: Response) => {
      const twiml = await handlers.incomingCall(parseParams(req, twilioVoiceParamsSchema));
      res.status(200).type(TWIML_CONTENT_TYPE).send(twiml);
    })
    .all(methodNotAllowed(["POST"]));

  router
    .route("/status")
    .post(...verified, async (req: Request, res: Response) => {
      await handlers.statusChanged(parseParams(req, twilioStatusParamsSchema));
      res.status(204).end();
    })
    .all(methodNotAllowed(["POST"]));

  return router;
}
