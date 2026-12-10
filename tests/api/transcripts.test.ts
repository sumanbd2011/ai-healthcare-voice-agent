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

const ACCOUNT_SID = `AC${"7".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-transcripts-0123";
const PUBLIC_BASE_URL = "https://clinic-transcripts.ngrok-free.app";
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
/** A fictional test card number (Luhn-valid), read out by the simulated caller. */
const SCRIPT = ["My card is 4111 1111 1111 1111."];
const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));

let server: RealtimeTestServer;
let callId = "";
const live: WsMessage[] = [];

before(async () => {
  server = await startRealtimeTestServer({
    env: { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, DEV_MEDIA_ECHO: "false" },
    overrides: { sttProvider: createSimulatedSttProvider({ script: SCRIPT }) },
  });

  // One simulated Twilio call, watched live by a receptionist on the call's transcript channel.
  const hooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  const call = { callSid: fakeSid("CA"), from: "+15555550164", to: "+15555550100" };
  const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
  assert.ok(stream !== null);
  callId = stream.parameters["callId"] ?? "";

  const watcher = await server.connectAs("reception-1", "staff");
  watcher.send({ type: "subscribe", id: "t", payload: { channel: `calls.transcript.${callId}` } });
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
  for (;;) {
    const message = await watcher.next("channel.message", 5000);
    live.push(message);
    if (message.payload.data.event === "transcript.segment") break;
  }
  await server.deps.transcriptService.settle();
});
after(() => server.close());

const transcriptUrl = (id: string, query = "") => `${server.api}/calls/${id}/transcript${query}`;

describe("A call's transcript: stored finals, live interims (step 5.4)", () => {
  it("the live channel carried interims (an unfinished card number hidden) and then the stored final, redacted", () => {
    const events = live.map((message) => message.payload.data as { event: string; interim?: { text: string }; segment?: { text: string } });
    const interims = events.filter((event) => event.event === "transcript.interim");
    assert.ok(interims.length > 0, "interim results were broadcast");
    for (const event of interims) assert.doesNotMatch(event.interim?.text ?? "", /\d{4}[ -]?\d{4}/);
    assert.equal(events.at(-1)?.segment?.text, "My card is [card number].");
    assert.equal(live.at(-1)?.payload.channel, `calls.transcript.${callId}`);
  });

  it("GET /calls/:id/transcript (staff): the final segment, redacted, no-store; the read is audited", async () => {
    const res = await request(transcriptUrl(callId), { headers: asUser("reception-1", "staff") });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.body.data.callId, callId);
    assert.equal(res.body.data.retentionDays, 30);
    assert.equal(res.body.data.hasMore, false);
    assert.equal(res.body.data.nextAfterSequence, 1);
    assert.equal(res.body.data.items.length, 1);
    const [segment] = res.body.data.items as Record<string, unknown>[];
    assert.deepEqual(
      { sequence: segment?.["sequence"], speaker: segment?.["speaker"], text: segment?.["text"], redactions: segment?.["redactions"] },
      { sequence: 1, speaker: "caller", text: "My card is [card number].", redactions: 1 },
    );
    assert.ok(Number(segment?.["endMs"]) > Number(segment?.["startMs"]));

    const audit = await server.deps.transcriptRepository.findAccess(callId);
    assert.equal(audit.at(-1)?.actorId, "reception-1");
    assert.equal(typeof audit.at(-1)?.requestId, "string");
    // Paging past the end: empty, and the cursor stays.
    const after1 = await request(transcriptUrl(callId, "?afterSequence=1"), { headers: asUser("admin-1", "admin") });
    assert.deepEqual([after1.status, after1.body.data.items, after1.body.data.nextAfterSequence], [200, [], 1]);
  });

  it("staff and admin only; unknown call 404; bad id / limit 422; GET only", async () => {
    assert.equal((await request(transcriptUrl(callId))).status, 401);
    assert.equal((await request(transcriptUrl(callId), { headers: asUser("patient-1", "patient") })).status, 403);
    assert.equal((await request(transcriptUrl(callId), { headers: asUser("doctor-1", "doctor") })).status, 403);
    assert.equal((await request(transcriptUrl(UNKNOWN_ID), { headers: asUser("reception-1", "staff") })).status, 404);
    assert.equal((await request(transcriptUrl("not-a-guid"), { headers: asUser("reception-1", "staff") })).status, 422);
    assert.equal((await request(transcriptUrl(callId, "?limit=501"), { headers: asUser("reception-1", "staff") })).status, 422);
    assert.equal((await request(transcriptUrl(callId), { method: "DELETE", headers: asUser("admin-1", "admin") })).status, 405);
    // Refused reads leave no audit entry for the unknown call.
    assert.deepEqual(await server.deps.transcriptRepository.findAccess(UNKNOWN_ID), []);
  });

  it("the live channel is staff/admin only, and only for a well-formed call id", async () => {
    for (const [userId, roles, channel] of [
      ["doctor-1", "doctor", `calls.transcript.${callId}`],
      ["patient-1", "patient", `calls.transcript.${callId}`],
      ["reception-1", "staff", "calls.transcript.not-a-guid"],
    ] as const) {
      const client = await server.connectAs(userId, roles);
      client.send({ type: "subscribe", id: "t", payload: { channel } });
      assert.equal((await client.next("error")).payload.code, "FORBIDDEN", `${roles} → ${channel}`);
      await client.dispose();
    }
  });

  it("following a transcript live is audited before the subscription; an unknown call is refused without an audit row", async () => {
    const before = (await server.deps.transcriptRepository.findAccess(callId)).length;
    const admin = await server.connectAs("admin-7", "admin");
    admin.send({ type: "subscribe", id: "t", payload: { channel: `calls.transcript.${callId}` } });
    await admin.next("subscribed");
    const audit = await server.deps.transcriptRepository.findAccess(callId);
    assert.equal(audit.length, before + 1);
    assert.deepEqual([audit.at(-1)?.actorId, audit.at(-1)?.actorRoles], ["admin-7", ["admin"]]);

    admin.send({ type: "subscribe", id: "u", payload: { channel: `calls.transcript.${UNKNOWN_ID}` } });
    assert.equal((await admin.next("error")).payload.code, "FORBIDDEN");
    assert.deepEqual(await server.deps.transcriptRepository.findAccess(UNKNOWN_ID), []);
    await admin.dispose();
  });
});
