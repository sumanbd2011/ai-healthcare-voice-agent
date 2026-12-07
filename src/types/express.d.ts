import type { AuthenticatedUser } from "../interfaces/auth.interface.js";

/**
 * Declaration merging: adds our own properties to Express's Request type,
 * so `req.auth` and `req.validated` are typed everywhere.
 */
declare global {
  namespace Express {
    interface Request {
      /** Set by the `authenticate` middleware. */
      auth?: AuthenticatedUser;
      /** Parsed, validated input set by `validateRequest`. Read it with `getValidated()`. */
      validated?: unknown;
      /** Twilio webhook parameters, set only after the X-Twilio-Signature check passed. */
      twilioParams?: Readonly<Record<string, string>>;
    }
  }
}

export {};
