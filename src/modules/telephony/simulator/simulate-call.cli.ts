/**
 * npm run simulate:call [-- --target http://localhost:3000] [--from +15555550123] [--to +15555550100]
 *                          [--audio path\to\file.wav] [--fast] [--dtmf 1] [--hold] [--client name]
 *
 * Plays Twilio against a RUNNING voice-service, the whole call:
 *  1. the signed incoming-call webhook (form-urlencoded, X-Twilio-Signature over PUBLIC_BASE_URL + path);
 *  2. the Media Stream the TwiML asks for: a signed WebSocket handshake, then connected → start
 *     (with the TwiML's parameters) → μ-law 8 kHz audio in 20 ms frames (real time unless --fast) → stop;
 *  3. the final status callback (completed + CallDuration).
 * --client name plays a BROWSER call instead (Voice JS SDK → TwiML App): From = "client:name", no To.
 * --hold keeps the call live after the audio until Enter is pressed (or stdin closes): time to watch
 * it on the dashboard's Live calls page (the dashboard E2E tests use it the same way).
 * It uses the same TWILIO_* / PUBLIC_BASE_URL settings as the server (.env; development placeholders
 * if unset), so the signatures match. Fictional numbers and synthetic audio; it never contacts Twilio.
 */
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

import { loadConfig } from "../../../config/index.js";
import { TWILIO_WEBHOOK_PATH } from "../../../constants/app.js";
import { maskPhone } from "../../../utils/mask-phone.js";
import { MULAW_FRAME_BYTES, mulawSeconds } from "../audio/mulaw.js";
import { readTelephoneWav } from "../audio/wav.js";
import { CALLER_AUDIO_FIXTURE } from "./synthetic-audio.js";
import { TwilioMediaSimulator } from "./twilio-media-simulator.js";
import { readConnectStream } from "./twiml-reader.js";
import { fakeSid, TwilioWebhookSimulator } from "./twilio-webhook-simulator.js";

const config = loadConfig();
if (config.isProduction || config.telephony.twilio === null) {
  console.error("simulate:call is a development tool: it needs NODE_ENV other than production and Twilio settings (or the development placeholders).");
  process.exit(1);
}
const { accountSid, authToken } = config.telephony.twilio;
/** G.711 μ-law digital silence. */
const MULAW_SILENCE = 0xff;

const { values } = parseArgs({
  options: {
    target: { type: "string", default: `http://localhost:${config.server.port}` },
    from: { type: "string", default: "+15555550123" },
    to: { type: "string", default: "+15555550100" },
    audio: { type: "string" },
    fast: { type: "boolean", default: false },
    dtmf: { type: "string" },
    hold: { type: "boolean", default: false },
    client: { type: "string" },
  },
});

const audio = readTelephoneWav(await readFile(values.audio ?? CALLER_AUDIO_FIXTURE));
const twilio = new TwilioWebhookSimulator({ targetBaseUrl: values.target, publicBaseUrl: config.telephony.publicBaseUrl, accountSid, authToken });
const call =
  values.client === undefined
    ? { callSid: fakeSid("CA"), from: values.from, to: values.to }
    : { callSid: fakeSid("CA"), from: `client:${values.client}`, to: "" };

console.log(`Simulated call ${call.callSid} from ${maskPhone(call.from)} → ${values.target} (signed for ${config.telephony.publicBaseUrl})`);
const answer =
  values.client === undefined
    ? await twilio.incomingCall(call, `${TWILIO_WEBHOOK_PATH}/voice`)
    : await twilio.post(
        `${TWILIO_WEBHOOK_PATH}/voice`,
        twilio.browserCallParams(call.callSid, values.client, config.telephony.voiceSdk?.twimlAppSid ?? fakeSid("AP")),
      );
console.log(`POST /voice → ${answer.status}`);
if (answer.status !== 200) {
  console.log(answer.body);
  process.exit(1);
}
const stream = readConnectStream(answer.body);
if (stream === null) {
  console.log("The TwiML has no <Connect><Stream>: nothing to stream.");
  process.exit(0);
}

// Twilio connects to the public stream URL; we connect to the target with the same path.
const streamPath = new URL(stream.url);
const targetUrl = `${values.target.replace(/^http/, "ws")}${streamPath.pathname}${streamPath.search}`;
console.log(`Media Stream → ${targetUrl} (signed for ${stream.url}), ${mulawSeconds(audio.length)} s of audio${values.fast ? " (fast)" : ""}`);
const startedAt = Date.now();
const media = await TwilioMediaSimulator.connect({
  targetUrl,
  streamUrl: stream.url,
  accountSid,
  authToken,
  callSid: call.callSid,
  customParameters: stream.parameters,
  realtime: !values.fast,
});
media.sendConnected();
media.sendStart();
const framesSent = await media.playAudio(audio);
if (values.dtmf !== undefined) for (const digit of values.dtmf) media.sendDtmf(digit);
if (values.hold) {
  console.log("Call is live: press Enter to hang up.");
  // Like Twilio: a live call keeps streaming (silence) every 20 ms, so the server's idle timeout never fires.
  const silence = new Uint8Array(MULAW_FRAME_BYTES).fill(MULAW_SILENCE);
  const keepStreaming = setInterval(() => {
    media.sendMedia(silence);
  }, 20);
  const input = createInterface({ input: process.stdin });
  await Promise.race([once(input, "line"), once(input, "close")]);
  input.close();
  clearInterval(keepStreaming);
}
media.sendStop();
const closed = await media.closed;
console.log(`Stream ${media.streamSid}: ${framesSent} frames sent; server closed with ${closed.code}${closed.reason === "" ? "" : ` (${closed.reason})`}`);

const durationSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
const final = await twilio.statusChanged(call, `${TWILIO_WEBHOOK_PATH}/status`, "completed", durationSeconds);
console.log(`POST /status (completed, ${durationSeconds} s) → ${final.status}`);
