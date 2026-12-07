import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { integrationEnv, integrationSkip } from "../helpers/integration.js";
import { startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";

process.env["LOG_LEVEL"] = "error";
const { createMigrator } = await import("../../src/infrastructure/database/migrator.js");
const { SqlServerCallRepository } = await import("../../src/modules/telephony/call.sqlserver.repository.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { TwilioMediaSimulator } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");
const { CALLER_AUDIO_FIXTURE } = await import("../../src/modules/telephony/simulator/synthetic-audio.js");
const { readTelephoneWav } = await import("../../src/modules/telephony/audio/wav.js");

const ACCOUNT_SID = `AC${"3".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-sql-0123456789ab";
const PUBLIC_BASE_URL = "https://clinic-sql.ngrok-free.app";

describe("Media Streams on SQL Server (DATA_PROVIDER=sqlserver, VoiceAgentTest)", { skip: integrationSkip }, () => {
  let server: RealtimeTestServer;

  before(async () => {
    const env = Object.fromEntries(
      Object.entries(
        integrationEnv({ TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, RATE_LIMIT_MAX_REQUESTS: "100000" }),
      ).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    server = await startRealtimeTestServer({ env });
    assert.ok(server.deps.database !== null);
    assert.ok(server.deps.callRepository instanceof SqlServerCallRepository);
    assert.equal((await createMigrator(server.deps.database).migrateToLatest()).error, undefined);
    await server.deps.database.deleteFrom("Calls").execute();
  });
  after(async () => {
    await server?.close();
    await server?.deps.database?.deleteFrom("Calls").execute();
    await server?.deps.database?.destroy();
  });

  it("a whole call: the token is consumed once, 200 frames are recorded, a replay is refused", async () => {
    const call = { callSid: fakeSid("CA"), from: "+15555550171", to: "+15555550100" };
    const webhooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
    const answer = await webhooks.incomingCall(call, "/api/v1/telephony/twilio/voice");
    assert.equal(answer.status, 200);
    const stream = readConnectStream(answer.body);
    assert.ok(stream !== null);
    const options = {
      targetUrl: server.mediaUrl,
      streamUrl: stream.url,
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      callSid: call.callSid,
      customParameters: stream.parameters,
    };

    const sim = await TwilioMediaSimulator.connect(options);
    const { framesSent, close } = await sim.run(readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE)));
    assert.deepEqual([framesSent, close.code], [200, 1000]);

    const replay = await TwilioMediaSimulator.connect(options);
    replay.sendStart();
    assert.equal((await replay.closed).code, 1008);
    await server.websockets.close(2000); // waits until every stream's end is recorded

    const stored = await server.deps.callRepository.findByCallSid(call.callSid);
    assert.deepEqual(
      [stored?.status, stored?.streamSid, stored?.mediaFrames, stored?.mediaBytes, stored?.answeredAt !== null, stored?.streamEndedAt !== null],
      ["completed", sim.streamSid, 200, 32_000, true, true],
    );
    const row = await server.deps.database?.selectFrom("Calls").select(["StreamTokenHash", "StreamTokenExpiresAt"]).where("CallSid", "=", call.callSid).executeTakeFirst();
    assert.deepEqual(row, { StreamTokenHash: null, StreamTokenExpiresAt: null }, "the token is gone after use");
  });
});
