import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadConfig } from "../../src/config/index.js";
import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import { CallService, STALE_ANSWERED_CALL_MS, STALE_UNANSWERED_CALL_MS } from "../../src/modules/telephony/call.service.js";
import { InMemoryCallRepository, type CallEntity } from "../../src/modules/telephony/call.repository.js";
import { fakeSid } from "../../src/modules/telephony/simulator/twilio-webhook-simulator.js";
import { readConnectStream } from "../../src/modules/telephony/simulator/twiml-reader.js";
import { MaintenanceService } from "../../src/services/maintenance.service.js";

const ACCOUNT_SID = `AC${"1".repeat(32)}`;
const MINUTE = 60_000;

function setup() {
  const config = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error", TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: "test-twilio-auth-token-0123456789abcdef" });
  let now = Date.parse("2030-01-07T03:00:00.000Z");
  const patients = new InMemoryPatientRepository();
  const calls = new InMemoryCallRepository(patients);
  const changes: CallEntity[] = [];
  const service = new CallService({ calls, patients, telephony: config.telephony, now: () => new Date(now), onCallChanged: (call) => changes.push(call) });

  /** Twilio's incoming-call webhook; `answer` = the Media Stream starts (call in progress). */
  async function ring({ answer }: { answer: boolean }): Promise<string> {
    const callSid = fakeSid("CA");
    const twiml = await service.incomingCall({ AccountSid: ACCOUNT_SID, CallSid: callSid, CallStatus: "ringing", Direction: "inbound", From: "+15555550123", To: "+15555550100" });
    const stream = readConnectStream(twiml);
    if (answer) {
      const attached = await service.attachStream({ callSid, callId: stream?.parameters.callId ?? "", streamToken: stream?.parameters.streamToken ?? "", streamSid: fakeSid("MZ") });
      assert.ok(attached);
    }
    return callSid;
  }
  const statusOf = async (callSid: string) => (await calls.findByCallSid(callSid))?.status;
  return { service, calls, changes, ring, statusOf, advance: (ms: number) => (now += ms) };
}

describe("stale calls (their end was never reported) are ended by maintenance", () => {
  it("a call whose Media Stream never started is ended as failed once it is more than 10 minutes old", async () => {
    const { service, ring, statusOf, advance, changes } = setup();
    const callSid = await ring({ answer: false });

    advance(STALE_UNANSWERED_CALL_MS);
    assert.equal(await service.endStaleCalls(100), 0);
    assert.equal(await statusOf(callSid), "ringing");

    advance(1);
    changes.length = 0;
    assert.equal(await service.endStaleCalls(100), 1);
    assert.equal(await statusOf(callSid), "failed");
    assert.deepEqual(
      changes.map((call) => [call.callSid, call.status, call.endedAt !== null]),
      [[callSid, "failed", true]],
      "broadcast like any other change (Live calls drops it)",
    );
  });

  it("an answered call stays live up to Twilio's time limit (+ margin), then is ended as completed", async () => {
    const { service, ring, statusOf, advance } = setup();
    const callSid = await ring({ answer: true });

    advance(3 * 60 * MINUTE); // a 3-hour call is still a real call
    assert.equal(await service.endStaleCalls(100), 0);
    assert.equal(await statusOf(callSid), "in-progress");

    advance(STALE_ANSWERED_CALL_MS - 3 * 60 * MINUTE);
    assert.equal(await service.endStaleCalls(100), 0, "exactly at the limit: still live");
    advance(1);
    assert.equal(await service.endStaleCalls(100), 1);
    assert.equal(await statusOf(callSid), "completed");
  });

  it("ended calls are left alone; a real end that arrived first wins", async () => {
    const { service, ring, statusOf, advance } = setup();
    const callSid = await ring({ answer: false });
    await service.statusChanged({ AccountSid: ACCOUNT_SID, CallSid: callSid, CallStatus: "no-answer", Direction: "inbound", From: "+15555550123", To: "+15555550100" });
    advance(STALE_UNANSWERED_CALL_MS + 1);
    assert.equal(await service.endStaleCalls(100), 0);
    assert.equal(await statusOf(callSid), "no-answer");
  });

  it("runs as the MaintenanceService task in batches (limit per batch)", async () => {
    const { service, ring, advance, calls } = setup();
    for (let i = 0; i < 5; i += 1) await ring({ answer: false });
    advance(STALE_UNANSWERED_CALL_MS + 1);
    const maintenance = new MaintenanceService([{ name: "stale-calls", store: { deleteExpired: (limit) => service.endStaleCalls(limit) } }], { batchSize: 2 });
    assert.deepEqual(await maintenance.runOnce(), { "stale-calls": 5 });
    const active = await calls.findPage({ state: "active", sortOrder: "asc", page: 1, pageSize: 10 });
    assert.equal(active.totalRecords, 0);
  });
});
