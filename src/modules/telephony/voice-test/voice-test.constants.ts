import { API_VERSION } from "../../../constants/app.js";
import type { Role } from "../../../interfaces/auth.interface.js";

/**
 * The dashboard's local voice test (step 5.1, DEVELOPMENT ONLY): the browser plays Twilio and sends
 * Twilio-shaped Media Stream events here. Never in the tunnel guard's allow-list.
 */
export const VOICE_TEST_MEDIA_PATH = `/ws/${API_VERSION}/telephony/voice-test` as const;

/** Who may run a local voice test: the people who also see Live calls. */
export const VOICE_TEST_ROLES: readonly Role[] = ["staff", "admin"];
