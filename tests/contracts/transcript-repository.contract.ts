/**
 * The transcript repository's CONTRACT, run against every implementation: in-memory in `npm test`,
 * SQL Server in `npm run test:integration`. Fictional words and numbers only.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";

import type { CallRepository } from "../../src/modules/telephony/call.repository.js";
import type { AgentTurnRecord } from "../../src/modules/telephony/transcripts/agent-turn.js";
import type { NewTranscriptSegment, TranscriptRepository } from "../../src/modules/telephony/transcripts/transcript.repository.js";

export interface TranscriptRepositories {
  calls: CallRepository;
  transcripts: TranscriptRepository;
  /** Moves the repository's clock (ms since epoch); retention is measured against it. */
  setNow: (ms: number) => void;
}

export interface TranscriptRepositoryContractOptions {
  /** Returns EMPTY repositories whose retention is RETENTION_MS and whose clock starts at T0. Called at the start of every test. */
  create: () => Promise<TranscriptRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

export const RETENTION_MS = 30 * 86_400_000;
export const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const iso = (ms: number) => new Date(ms).toISOString();

async function newCall(calls: CallRepository): Promise<string> {
  const { call } = await calls.upsertInbound({
    callSid: `CA${randomBytes(16).toString("hex")}`,
    accountSid: `AC${"1".repeat(32)}`,
    direction: "inbound",
    fromNumber: "+15555550123",
    toNumber: "+15555550100",
    status: "in-progress",
    patientId: null,
    callerMatch: "none",
    startedAt: iso(T0),
    streamTokenHash: createHash("sha256").update("token").digest("hex"),
    streamTokenExpiresAt: iso(T0 + 120_000),
  });
  return call.id;
}

function segment(callId: string, overrides: Partial<NewTranscriptSegment> = {}): NewTranscriptSegment {
  return {
    callId,
    speaker: "caller",
    text: "I would like to book an appointment.",
    startMs: 400,
    endMs: 2200,
    confidence: 0.95,
    redactions: 0,
    createdAt: iso(T0),
    ...overrides,
  };
}

export function describeTranscriptRepositoryContract(name: string, options: TranscriptRepositoryContractOptions): void {
  describe(`TranscriptRepository contract: ${name}`, { skip: options.skip ?? false }, () => {
    if (options.close !== undefined) after(options.close);

    it("append numbers a call's segments 1, 2, 3 and keeps every field (unicode text, confidence, redactions)", async () => {
      const { calls, transcripts } = await options.create();
      const callId = await newCall(calls);
      const first = await transcripts.append(segment(callId));
      const second = await transcripts.append(segment(callId, { text: "Café ✓ বাংলা [card number]", confidence: null, redactions: 1, speaker: "agent", startMs: 2500, endMs: 4000 }));
      assert.ok(first !== undefined && second !== undefined);
      assert.match(first.id, GUID);
      assert.equal(first.callId, callId);
      assert.deepEqual(
        { ...first, id: "x" },
        { id: "x", callId, sequence: 1, speaker: "caller", text: "I would like to book an appointment.", startMs: 400, endMs: 2200, confidence: 0.95, redactions: 0, createdAt: iso(T0), agentTurn: null },
      );
      assert.equal(second.sequence, 2);
      assert.equal(second.text, "Café ✓ বাংলা [card number]");
      assert.equal(second.confidence, null);
      assert.equal(second.speaker, "agent");
      assert.equal(second.redactions, 1);
    });

    it("an agent segment keeps its turn record (kinds, tools, timings, handoff); caller segments have none", async () => {
      const { calls, transcripts } = await options.create();
      const callId = await newCall(calls);
      const turn: AgentTurnRecord = {
        kind: "model",
        greeting: false,
        outcome: "answered",
        guardrail: null,
        tools: [
          { name: "verify_identity", ok: true, code: null },
          { name: "book_appointment", ok: false, code: "slot_unavailable" },
        ],
        firstTextMs: 812,
        totalMs: 2450,
        handoff: "caller-request",
      };
      await transcripts.append(segment(callId));
      const stored = await transcripts.append(segment(callId, { speaker: "agent", text: "Your appointment is booked.", startMs: 2600, endMs: 2600, confidence: null, agentTurn: turn }));
      assert.deepEqual(stored?.agentTurn, turn);
      const [caller, agent] = await transcripts.findAfter(callId, 0, 10);
      assert.equal(caller?.agentTurn, null);
      assert.deepEqual(agent?.agentTurn, turn);
    });

    it("text of exactly TRANSCRIPT_TEXT_MAX (4000) characters is stored whole (the service never sends more)", async () => {
      const { calls, transcripts } = await options.create();
      const callId = await newCall(calls);
      const text = `${"[number] x ".repeat(363)}বাংলা ✓`.padEnd(4000, "é");
      assert.equal(text.length, 4000);
      assert.equal((await transcripts.append(segment(callId, { text })))?.text, text);
      assert.equal((await transcripts.findAfter(callId, 0, 1))[0]?.text, text);
    });

    it("an unknown or malformed call id stores nothing (undefined)", async () => {
      const { transcripts } = await options.create();
      assert.equal(await transcripts.append(segment(UNKNOWN_ID)), undefined);
      assert.equal(await transcripts.append(segment("not-a-guid")), undefined);
      assert.deepEqual(await transcripts.findAfter("not-a-guid", 0, 10), []);
    });

    it("parallel appends get 1…n with no gap and no duplicate, per call", async () => {
      const { calls, transcripts } = await options.create();
      const a = await newCall(calls);
      const b = await newCall(calls);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => transcripts.append(segment(i % 2 === 0 ? a : b, { text: `piece ${i}` }))));
      for (const callId of [a, b]) {
        const sequences = results.filter((r) => r?.callId === callId).map((r) => r?.sequence ?? 0).sort((x, y) => x - y);
        assert.deepEqual(sequences, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      }
    });

    it("findAfter: oldest first, sequence > afterSequence, at most limit, any GUID case", async () => {
      const { calls, transcripts } = await options.create();
      const callId = await newCall(calls);
      for (let i = 1; i <= 5; i += 1) await transcripts.append(segment(callId, { text: `line ${i}` }));
      assert.deepEqual((await transcripts.findAfter(callId, 0, 10)).map((s) => s.sequence), [1, 2, 3, 4, 5]);
      assert.deepEqual((await transcripts.findAfter(callId, 2, 2)).map((s) => s.text), ["line 3", "line 4"]);
      assert.deepEqual((await transcripts.findAfter(callId.toUpperCase(), 4, 10)).map((s) => s.sequence), [5]);
      assert.deepEqual(await transcripts.findAfter(callId, 5, 10), []);
      assert.deepEqual(await transcripts.findAfter(UNKNOWN_ID, 0, 10), []);
    });

    it("deleteExpired removes segments older than the retention, at most `limit` per run", async () => {
      const { calls, transcripts, setNow } = await options.create();
      const callId = await newCall(calls);
      await transcripts.append(segment(callId, { text: "old 1", createdAt: iso(T0) }));
      await transcripts.append(segment(callId, { text: "old 2", createdAt: iso(T0 + 1000) }));
      await transcripts.append(segment(callId, { text: "recent", createdAt: iso(T0 + 2 * 86_400_000) }));

      setNow(T0 + RETENTION_MS); // exactly the retention: nothing is older yet
      assert.equal(await transcripts.deleteExpired(10), 0);

      setNow(T0 + RETENTION_MS + 1 * 86_400_000);
      assert.equal(await transcripts.deleteExpired(1), 1);
      assert.equal(await transcripts.deleteExpired(10), 1);
      assert.equal(await transcripts.deleteExpired(10), 0);
      assert.deepEqual((await transcripts.findAfter(callId, 0, 10)).map((s) => s.text), ["recent"]);
      // Numbering continues after a deletion (no reuse of a sequence).
      assert.equal((await transcripts.append(segment(callId, { createdAt: iso(T0 + RETENTION_MS + 86_400_000) })))?.sequence, 4);
    });

    it("the read audit: who, which call, when (oldest first); no foreign key (it outlives the call)", async () => {
      const { transcripts } = await options.create();
      // No call needed: like PhiAccessLog, the audit has no foreign key.
      await transcripts.logAccess({ callId: UNKNOWN_ID, actorId: "reception-1", actorRoles: ["staff"], requestId: "req-1", accessedAt: iso(T0) });
      await transcripts.logAccess({ callId: UNKNOWN_ID.toUpperCase(), actorId: "admin-1", actorRoles: ["admin", "staff"], requestId: null, accessedAt: iso(T0 + 1000) });
      assert.deepEqual(await transcripts.findAccess(UNKNOWN_ID), [
        { callId: UNKNOWN_ID, actorId: "reception-1", actorRoles: ["staff"], requestId: "req-1", accessedAt: iso(T0) },
        { callId: UNKNOWN_ID, actorId: "admin-1", actorRoles: ["admin", "staff"], requestId: null, accessedAt: iso(T0 + 1000) },
      ]);
      assert.deepEqual(await transcripts.findAccess("6f1d3c8e-2b7a-4c1e-9f00-000000000001"), []);
    });
  });
}
