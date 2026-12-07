/**
 * npm run simulate:call [-- --target http://localhost:3000] [--from +15555550123] [--to +15555550100]
 *
 * Plays Twilio against a RUNNING voice-service: a signed incoming-call webhook (form-urlencoded,
 * X-Twilio-Signature over PUBLIC_BASE_URL + path), then the status callbacks. It uses the same
 * TWILIO_* / PUBLIC_BASE_URL settings as the server (.env; development placeholders if unset),
 * so the signatures match. Fictional numbers only; it never contacts Twilio.
 */
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/index.js";
import { TWILIO_WEBHOOK_PATH } from "../../../constants/app.js";
import { maskPhone } from "../../../utils/mask-phone.js";
import { fakeSid, TwilioWebhookSimulator } from "./twilio-webhook-simulator.js";

const config = loadConfig();
if (config.isProduction || config.telephony.twilio === null) {
  console.error("simulate:call is a development tool: it needs NODE_ENV other than production and Twilio settings (or the development placeholders).");
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    target: { type: "string", default: `http://localhost:${config.server.port}` },
    from: { type: "string", default: "+15555550123" },
    to: { type: "string", default: "+15555550100" },
  },
});

const twilio = new TwilioWebhookSimulator({
  targetBaseUrl: values.target,
  publicBaseUrl: config.telephony.publicBaseUrl,
  accountSid: config.telephony.twilio.accountSid,
  authToken: config.telephony.twilio.authToken,
});
const call = { callSid: fakeSid("CA"), from: values.from, to: values.to };

console.log(`Simulated call ${call.callSid} from ${maskPhone(call.from)} → ${values.target} (signed for ${config.telephony.publicBaseUrl})`);
const answer = await twilio.incomingCall(call, `${TWILIO_WEBHOOK_PATH}/voice`);
console.log(`POST /voice → ${answer.status}\n${answer.body}`);
if (answer.status !== 200) process.exit(1);

for (const status of ["in-progress", "completed"] as const) {
  const result = await twilio.statusChanged(call, `${TWILIO_WEBHOOK_PATH}/status`, status, status === "completed" ? 3 : undefined);
  console.log(`POST /status (${status}) → ${result.status}`);
}
