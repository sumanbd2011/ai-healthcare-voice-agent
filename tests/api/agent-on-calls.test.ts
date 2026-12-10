/**
 * Step 6.6 end to end: a simulated Twilio call through the real server with AGENT_ON_CALLS=true.
 * The agent greets, hears the caller's final (simulated STT) and answers in TEXT; an emergency is
 * handed to staff, recorded on the call and broadcast on `calls.live`. Fictional numbers only.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { request } from "../helpers/http.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";
import type { WsMessage } from "../helpers/ws-client.js";

const { createSimulatedSttProvider } = await import("../../src/modules/speech/stt/simulated-stt.provider.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { TwilioMediaSimulator } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");
const { CALLER_AUDIO_FIXTURE } = await import("../../src/modules/telephony/simulator/synthetic-audio.js");
const { readTelephoneWav } = await import("../../src/modules/telephony/audio/wav.js");
const { EMERGENCY_REPLY } = await import("../../src/modules/conversation/receptionist/guardrails.js");

const ACCOUNT_SID = `AC${"6".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-agent-on-calls-01";
const PUBLIC_BASE_URL = "https://clinic-agent.ngrok-free.app";
const GREETING = "Hello, thank you for calling. How can I help you today?";
const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));

let server: RealtimeTestServer;
let callId = "";
const transcriptEvents: Record<string, unknown>[] = [];
const callUpdates: Record<string, unknown>[] = [];

before(async () => {
  server = await startRealtimeTestServer({
    env: { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, DEV_MEDIA_ECHO: "false", AGENT_ON_CALLS: "true" },
    overrides: { sttProvider: createSimulatedSttProvider({ script: ["My father has chest pain."] }) },
  });
  assert.ok(server.websockets.callAgents !== null, "the agent is attached to calls");

  const hooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  const call = { callSid: fakeSid("CA"), from: "+15555550175", to: "+15555550100" };
  const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
  assert.ok(stream !== null);
  callId = stream.parameters["callId"] ?? "";

  const watcher = await server.connectAs("reception-1", "staff");
  watcher.send({ type: "subscribe", id: "t", payload: { channel: `calls.transcript.${callId}` } });
  await watcher.next("subscribed");
  watcher.send({ type: "subscribe", id: "l", payload: { channel: "calls.live" } });
  await watcher.next("subscribed");

  const sim = await TwilioMediaSimulator.connect({
    targetUrl: server.mediaUrl,
    streamUrl: stream.url,
    accountSid: ACCOUNT_SID,
    authToken: AUTH_TOKEN,
    callSid: call.callSid,
    customParameters: stream.parameters,
  });
  await sim.run(audio);
  // Read the live messages until the agent's emergency reply and the handed-off call both arrived.
  // The stream's end is broadcast after the agent finished (detachStream follows the STT handler's onEnd).
  let sawReply = false;
  let sawHandoff = false;
  let sawStreamEnd = false;
  while (!sawReply || !sawHandoff || !sawStreamEnd) {
    const message = await watcher.next("channel.message", 5000);
    const data = message.payload.data as Record<string, unknown>;
    if (message.payload.channel === "calls.live") {
      callUpdates.push(data);
      const updated = data["call"] as { id: string; handoff: unknown; stream: { endedAt: string | null } } | undefined;
      if (updated?.id === callId && updated.handoff !== null) sawHandoff = true;
      if (updated?.id === callId && updated.stream.endedAt !== null) sawStreamEnd = true;
    } else {
      transcriptEvents.push(data);
      const segment = data["segment"] as { text?: string } | undefined;
      if (segment?.text === EMERGENCY_REPLY) sawReply = true;
    }
  }
  await server.deps.transcriptService.settle();
});
after(() => server.close());

describe("The voice agent on a call, text mode (AGENT_ON_CALLS=true, step 6.6)", () => {
  it("the transcript: the agent's greeting, the caller's words, the agent's fixed emergency reply, each agent line with its turn record", async () => {
    const res = await request(`${server.api}/calls/${callId}/transcript`, { headers: asUser("reception-1", "staff") });
    assert.equal(res.status, 200);
    const items = res.body.data.items as { speaker: string; text: string; agentTurn: Record<string, unknown> | null }[];
    assert.deepEqual(
      items.map((s) => [s.speaker, s.text]),
      [
        ["agent", GREETING],
        ["caller", "My father has chest pain."],
        ["agent", EMERGENCY_REPLY],
      ],
    );
    assert.deepEqual([items[0]?.agentTurn?.["greeting"], items[0]?.agentTurn?.["kind"]], [true, "model"]);
    assert.equal(items[1]?.agentTurn, null);
    assert.deepEqual([items[2]?.agentTurn?.["kind"], items[2]?.agentTurn?.["handoff"]], ["emergency", "emergency"]);
    assert.ok(transcriptEvents.some((event) => (event["segment"] as { speaker?: string } | undefined)?.speaker === "agent"), "agent lines are broadcast live");
  });

  it("the handoff is on the call (GET /calls/:id) and was broadcast on calls.live, masked as always", async () => {
    const res = await request(`${server.api}/calls/${callId}`, { headers: asUser("reception-1", "staff") });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.handoff.reason, "emergency");
    assert.equal(typeof res.body.data.handoff.at, "string");
    const text = JSON.stringify(callUpdates);
    assert.match(text, /"reason":"emergency"/);
    assert.equal(text.includes("5555550175"), false);
  });

  it("the call's agent is gone once the stream ended", () => {
    assert.equal(server.websockets.callAgents?.size, 0);
  });
});
