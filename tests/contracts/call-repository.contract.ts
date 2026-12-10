/**
 * The call repository's CONTRACT, run against every implementation: in-memory in `npm test`,
 * SQL Server in `npm run test:integration`. Fictional numbers (555-01xx) and SIDs only.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";

import type { PatientRepository } from "../../src/modules/patients/patient.repository.js";
import type { CallRepository, NewInboundCall } from "../../src/modules/telephony/call.repository.js";

export interface CallRepositories {
  patients: PatientRepository;
  calls: CallRepository;
}

export interface CallRepositoryContractOptions {
  /** Returns EMPTY repositories. Called at the start of every test. */
  create: () => Promise<CallRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-F]{16}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const T0 = "2026-12-07T09:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const sid = (prefix = "CA") => `${prefix}${randomBytes(16).toString("hex")}`;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

function inbound(overrides: Partial<NewInboundCall> = {}): NewInboundCall {
  return {
    callSid: sid(),
    accountSid: `AC${"1".repeat(32)}`,
    direction: "inbound",
    fromNumber: "+15555550123",
    toNumber: "+15555550100",
    status: "ringing",
    patientId: null,
    callerMatch: "none",
    startedAt: T0,
    streamTokenHash: hash("token-1"),
    streamTokenExpiresAt: at(120),
    ...overrides,
  };
}

export function describeCallRepositoryContract(name: string, options: CallRepositoryContractOptions): void {
  describe(`CallRepository contract: ${name}`, { skip: options.skip ?? false }, () => {
    if (options.close !== undefined) after(options.close);

    it("upsertInbound creates a call (GUID id, version, active timeline) and finds it by id and CallSid", async () => {
      const { calls } = await options.create();
      const input = inbound();
      const { call, created } = await calls.upsertInbound(input);
      assert.equal(created, true);
      assert.match(call.id, GUID);
      assert.match(call.version, VERSION);
      assert.equal(call.callSid, input.callSid);
      assert.equal(call.fromNumber, "+15555550123");
      assert.equal(call.status, "ringing");
      assert.deepEqual([call.startedAt, call.answeredAt, call.endedAt, call.durationSeconds], [T0, null, null, null]);
      assert.deepEqual([call.streamSid, call.mediaFrames, call.mediaBytes, call.handoff], [null, 0, 0, null]);
      assert.deepEqual(await calls.findById(call.id.toUpperCase()), call);
      assert.deepEqual(await calls.findByCallSid(input.callSid), call);
      assert.equal(await calls.findByCallSid(input.callSid.toUpperCase()), undefined, "SIDs are case-sensitive");
      assert.equal(await calls.findById(UNKNOWN_ID), undefined);
      assert.equal(await calls.findById("not-a-guid"), undefined);
    });

    it("a retried webhook (same CallSid) keeps the call and replaces the stream token", async () => {
      const { calls } = await options.create();
      const input = inbound();
      const first = await calls.upsertInbound(input);
      const retry = await calls.upsertInbound({ ...input, streamTokenHash: hash("token-2"), startedAt: at(5), streamTokenExpiresAt: at(125) });
      assert.equal(retry.created, false);
      assert.equal(retry.call.id, first.call.id);
      assert.equal(retry.call.startedAt, T0, "the call's start does not move");
      assert.notEqual(retry.call.version, first.call.version);
      assert.equal(await calls.consumeStreamToken(input.callSid, hash("token-1"), at(10)), undefined, "the old token is gone");
      assert.ok(await calls.consumeStreamToken(input.callSid, hash("token-2"), at(10)));
    });

    it("parallel retries of the same CallSid → one call", async () => {
      const { calls } = await options.create();
      const input = inbound();
      const results = await Promise.all(Array.from({ length: 5 }, () => calls.upsertInbound(input)));
      assert.equal(results.filter((result) => result.created).length, 1);
      assert.equal(new Set(results.map((result) => result.call.id)).size, 1);
    });

    it("stream token: single use, must match, must not be expired", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      assert.equal(await calls.consumeStreamToken(input.callSid, hash("wrong"), at(1)), undefined);
      assert.equal(await calls.consumeStreamToken(input.callSid, hash("token-1"), at(120)), undefined, "expired at the deadline");
      const consumed = await calls.consumeStreamToken(input.callSid, hash("token-1"), at(119));
      assert.equal(consumed?.callSid, input.callSid);
      assert.equal(await calls.consumeStreamToken(input.callSid, hash("token-1"), at(119)), undefined, "second use refused");
      assert.equal(await calls.consumeStreamToken(sid(), hash("token-1"), at(1)), undefined);
    });

    it("races: 10 parallel consumes of one stream token → exactly 1 succeeds", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      const results = await Promise.all(Array.from({ length: 10 }, () => calls.consumeStreamToken(input.callSid, hash("token-1"), at(1))));
      assert.equal(results.filter((result) => result !== undefined).length, 1);
    });

    it("applyStatus moves only forward: ringing → in-progress → completed; late/duplicate/backwards change nothing", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      const answered = await calls.applyStatus(input.callSid, { status: "in-progress", at: at(3) });
      assert.equal(answered?.changed, true);
      assert.equal(answered?.call.answeredAt, at(3));
      assert.equal((await calls.applyStatus(input.callSid, { status: "ringing", at: at(4) }))?.changed, false, "backwards");
      assert.equal((await calls.applyStatus(input.callSid, { status: "in-progress", at: at(5) }))?.changed, false, "duplicate");

      const ended = await calls.applyStatus(input.callSid, { status: "completed", at: at(63) });
      assert.equal(ended?.changed, true);
      assert.deepEqual([ended?.call.status, ended?.call.endedAt, ended?.call.durationSeconds], ["completed", at(63), 60]);
      assert.equal((await calls.applyStatus(input.callSid, { status: "failed", at: at(70) }))?.changed, false, "an end is final");
      // Twilio's final callback may bring the exact duration later.
      const exact = await calls.applyStatus(input.callSid, { status: "completed", at: at(70), durationSeconds: 61 });
      assert.equal(exact?.changed, true);
      assert.deepEqual([exact?.call.endedAt, exact?.call.durationSeconds], [at(63), 61]);
      assert.equal(await calls.applyStatus(sid(), { status: "completed", at: at(1) }), undefined);
    });

    it("busy / no-answer without an answer: ended with duration 0", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      const result = await calls.applyStatus(input.callSid, { status: "no-answer", at: at(30) });
      assert.deepEqual([result?.call.status, result?.call.answeredAt, result?.call.durationSeconds], ["no-answer", null, 0]);
    });

    it("races: parallel status callbacks converge on the furthest status", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      await Promise.all(
        (["in-progress", "completed", "ringing", "in-progress", "completed"] as const).map((status, index) => calls.applyStatus(input.callSid, { status, at: at(index + 1) })),
      );
      const call = await calls.findByCallSid(input.callSid);
      assert.equal(call?.status, "completed");
      assert.notEqual(call?.endedAt, null);
    });

    it("records the stream start and end (frames, bytes)", async () => {
      const { calls } = await options.create();
      const input = inbound();
      await calls.upsertInbound(input);
      const streamSid = sid("MZ");
      const started = await calls.recordStreamStart(input.callSid, streamSid, at(2));
      assert.deepEqual([started?.streamSid, started?.streamStartedAt], [streamSid, at(2)]);
      const ended = await calls.recordStreamEnd(input.callSid, { at: at(12), mediaFrames: 500, mediaBytes: 80_000 });
      assert.deepEqual([ended?.streamEndedAt, ended?.mediaFrames, ended?.mediaBytes], [at(12), 500, 80_000]);
      assert.equal(await calls.recordStreamStart(sid(), streamSid, at(2)), undefined);
    });

    it("findPage: active/ended, status, patient and time filters; newest first; complete paging", async () => {
      const { calls, patients } = await options.create();
      const patient = await patients.create({
        firstName: "Contract",
        lastName: "Caller",
        dateOfBirth: "1990-01-01",
        phone: "+15555550177",
        email: null,
        preferredLanguage: "en",
        userId: null,
        createdAt: T0,
        updatedAt: T0,
      });
      const created = [];
      for (let index = 0; index < 5; index += 1) {
        const input = inbound({ startedAt: at(index * 60), ...(index === 1 ? { patientId: patient.id, callerMatch: "single" as const } : {}) });
        created.push((await calls.upsertInbound(input)).call);
      }
      await calls.applyStatus(created[0]?.callSid ?? "", { status: "completed", at: at(30) });
      await calls.applyStatus(created[2]?.callSid ?? "", { status: "busy", at: at(130) });

      const all = await calls.findPage({ page: 1, pageSize: 10, sortOrder: "desc" });
      assert.equal(all.totalRecords, 5);
      assert.deepEqual(all.items.map((call) => call.id), [...created].reverse().map((call) => call.id));

      const active = await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", state: "active" });
      assert.deepEqual(active.items.map((call) => call.id), [created[1]?.id, created[3]?.id, created[4]?.id]);
      const ended = await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", state: "ended" });
      assert.deepEqual(ended.items.map((call) => call.id), [created[0]?.id, created[2]?.id]);
      assert.equal((await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", status: "busy" })).totalRecords, 1);
      assert.deepEqual((await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", patientId: patient.id.toUpperCase() })).items.map((c) => c.id), [created[1]?.id]);
      assert.equal((await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", patientId: "not-a-guid" })).totalRecords, 0);
      const window = await calls.findPage({ page: 1, pageSize: 10, sortOrder: "asc", startedFrom: at(60), startedTo: at(180) });
      assert.deepEqual(window.items.map((call) => call.id), [created[1]?.id, created[2]?.id]);

      const pages = [];
      for (let page = 1; page <= 3; page += 1) pages.push(...(await calls.findPage({ page, pageSize: 2, sortOrder: "desc" })).items.map((c) => c.id));
      assert.deepEqual(pages, all.items.map((call) => call.id));
    });

    it("recordHandoff: the first handoff is kept (new version, in findById and findPage); later ones change nothing; unknown id → undefined", async () => {
      const { calls } = await options.create();
      const { call } = await calls.upsertInbound(inbound({ status: "in-progress" }));
      const first = await calls.recordHandoff(call.id.toUpperCase(), { reason: "emergency", at: at(30) });
      assert.deepEqual(first?.handoff, { reason: "emergency", at: at(30) });
      assert.notEqual(first?.version, call.version);
      const second = await calls.recordHandoff(call.id, { reason: "caller-request", at: at(60) });
      assert.deepEqual(second?.handoff, { reason: "emergency", at: at(30) });
      assert.equal(second?.version, first?.version);
      assert.deepEqual((await calls.findById(call.id))?.handoff, { reason: "emergency", at: at(30) });
      const page = await calls.findPage({ page: 1, pageSize: 10, sortOrder: "desc" });
      assert.deepEqual(page.items.find((c) => c.id === call.id)?.handoff, { reason: "emergency", at: at(30) });
      assert.equal(await calls.recordHandoff(UNKNOWN_ID, { reason: "emergency", at: at(30) }), undefined);
      assert.equal(await calls.recordHandoff("not-a-guid", { reason: "emergency", at: at(30) }), undefined);
    });

    it("races: 10 parallel handoffs → exactly one reason is kept, and every answer shows it", async () => {
      const { calls } = await options.create();
      const { call } = await calls.upsertInbound(inbound({ status: "in-progress" }));
      const reasons = ["emergency", "caller-request", "cannot-help", "verification-failed", "limit-reached"] as const;
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => calls.recordHandoff(call.id, { reason: reasons[i % reasons.length] ?? "emergency", at: at(i) })));
      const kept = (await calls.findById(call.id))?.handoff;
      assert.ok(kept !== null && kept !== undefined);
      for (const result of results) assert.deepEqual(result?.handoff, kept);
    });

    it("deleting the caller's patient keeps the call, without the link (ON DELETE SET NULL)", async () => {
      const { calls, patients } = await options.create();
      const patient = await patients.create({
        firstName: "Gone",
        lastName: "Caller",
        dateOfBirth: "1990-01-01",
        phone: "+15555550188",
        email: null,
        preferredLanguage: "en",
        userId: null,
        createdAt: T0,
        updatedAt: T0,
      });
      const { call } = await calls.upsertInbound(inbound({ patientId: patient.id, callerMatch: "single" }));
      assert.equal(call.patientId, patient.id);
      assert.equal(await patients.delete(patient.id), true);
      const after = await calls.findById(call.id);
      assert.equal(after?.patientId, null);
      assert.equal(after?.callerMatch, "single");
    });
  });
}
