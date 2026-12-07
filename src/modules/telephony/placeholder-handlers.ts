import { logger } from "../../utils/logger.js";
import { maskPhone } from "../../utils/mask-phone.js";
import { sayAndHangup } from "./twiml.js";
import type { TwilioWebhookHandlers } from "./twilio.routes.js";

/** Step 4.1 only: proves the secured webhook path end to end before calls are stored (4.2). */
export function createPlaceholderTwilioHandlers(): TwilioWebhookHandlers {
  return {
    async incomingCall(params) {
      logger.info("Incoming call (placeholder)", { callSid: params.CallSid, fromMasked: maskPhone(params.From) });
      return sayAndHangup("Thank you for calling. The voice assistant is not available yet. Goodbye.");
    },
    async statusChanged(params) {
      logger.info("Call status (placeholder)", { callSid: params.CallSid, status: params.CallStatus });
    },
  };
}
