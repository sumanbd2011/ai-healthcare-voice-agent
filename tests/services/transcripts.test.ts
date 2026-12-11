import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { withFakeTime } from "../helpers/fake-time.js";
import { loadConfig } from "../../src/config/index.js";
import { createChannelAuthorizer } from "../../src/modules/realtime/channel-authorization.js";
import type { AuthenticatedUser } from "../../src/interfaces/auth.interface.js";
import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import type { SttEvent } from "../../src/modules/speech/stt/stt.types.js";
import { InMemoryCallRepository } from "../../src/modules/telephony/call.repository.js";
import { endsWithDigits, passesLuhn, redactCardsAcross, redactTranscript, startsWithDigits } from "../../src/modules/telephony/transcripts/transcript-redaction.js";
import type { AgentTurnRecord } from "../../src/modules/telephony/transcripts/agent-turn.js";
import { InMemoryTranscriptRepository, type NewTranscriptSegment } from "../../src/modules/telephony/transcripts/transcript.repository.js";
import { CARD_HOLD_MS, TranscriptService, type TranscriptLiveMessage } from "../../src/modules/telephony/transcripts/transcript.service.js";
import { AppError } from "../../src/utils/app-error.js";

describe("Transcript redaction (TRANSCRIPT_REDACTION)", () => {
  it("Luhn: real test card numbers pass, a typo does not", () => {
    assert.equal(passesLuhn("4111111111111111"), true);
    assert.equal(passesLuhn("4242424242424242"), true);
    assert.equal(passesLuhn("4111111111111112"), false);
  });

  it("standard: card numbers (Luhn) and SSN-shaped IDs only; other numbers stay", () => {
    assert.deepEqual(redactTranscript("My card is 4111 1111 1111 1111, thanks.", "standard"), { text: "My card is [card number], thanks.", redactions: 1 });
    assert.deepEqual(redactTranscript("It's 4242-4242-4242-4242 and 123-45-6789.", "standard"), {
      text: "It's [card number] and [ID number].",
      redactions: 2,
    });
    // Not a card (fails Luhn), a phone number, a date, a time: kept (the clinic needs them; access is controlled).
    const kept = "Order 1234 5678 9012 3456, call 555-0123, born 12/05/1980 at 3 pm in room 12.";
    assert.deepEqual(redactTranscript(kept, "standard"), { text: kept, redactions: 0 });
  });

  it("strict: also every run of 4+ digits", () => {
    assert.deepEqual(redactTranscript("Call 555-0123, born 12/05/1980, room 12, card 4111111111111111.", "strict"), {
      text: "Call [number], born [number], room 12, card [card number].",
      redactions: 3,
    });
  });

  it("interim text: an unfinished card number (8+ digits) is hidden until the final decides", () => {
    assert.deepEqual(redactTranscript("My card is 4111 1111", "standard", { interim: true }), { text: "My card is [number]", redactions: 1 });
    assert.deepEqual(redactTranscript("My card is 4111", "standard", { interim: true }), { text: "My card is 4111", redactions: 0 });
    assert.deepEqual(redactTranscript("My card is 4111 1111", "standard"), { text: "My card is 4111 1111", redactions: 0 });
  });
});

const CALL_SID = `CA${"a".repeat(32)}`;
const staff: AuthenticatedUser = { id: "reception-1", roles: ["staff"], method: "mock" };
const NOW = new Date("2026-12-08T10:00:00.000Z");

async function setUp(wrap: (repository: InMemoryTranscriptRepository) => InMemoryTranscriptRepository = (r) => r, redaction: "standard" | "strict" = "standard") {
  const calls = new InMemoryCallRepository(new InMemoryPatientRepository());
  const { call } = await calls.upsertInbound({
    callSid: CALL_SID,
    accountSid: `AC${"1".repeat(32)}`,
    direction: "inbound",
    fromNumber: "+15555550123",
    toNumber: "+15555550100",
    status: "in-progress",
    patientId: null,
    callerMatch: "none",
    startedAt: NOW.toISOString(),
    streamTokenHash: "0".repeat(64),
    streamTokenExpiresAt: NOW.toISOString(),
  });
  const repository = wrap(new InMemoryTranscriptRepository(calls, { retentionMs: 30 * 86_400_000 }));
  const published: TranscriptLiveMessage[] = [];
  const service = new TranscriptService({
    repository,
    calls,
    publish: (_callId, message) => published.push(message),
    redaction,
    retentionDays: 30,
    now: () => NOW,
  });
  return { callId: call.id, repository, service, published };
}

const interim = (segment: number, text: string): SttEvent => ({ type: "transcript", segment, isFinal: false, text, startMs: 100, endMs: 900, confidence: 0.8 });
const final = (segment: number, text: string): SttEvent => ({ type: "transcript", segment, isFinal: true, text, startMs: 100 + segment * 1000, endMs: 900 + segment * 1000, confidence: 0.9 });

describe("TranscriptService: STT events → stored finals + live interims", () => {
  it("interims are broadcast (redacted) and never stored; finals are stored and broadcast; other events are ignored", async () => {
    const { callId, repository, service, published } = await setUp();
    service.handleSttEvent(callId, { type: "speech-started", segment: 1, atMs: 100 });
    service.handleSttEvent(callId, interim(1, "My card is 4111 1111"));
    service.handleSttEvent(callId, final(1, "My card is 4111 1111 1111 1111."));
    service.handleSttEvent(callId, { type: "utterance-end", segment: 1, atMs: 2000 });
    await service.settle();

    assert.deepEqual(published, [
      { event: "transcript.interim", interim: { callId, segment: 1, speaker: "caller", text: "My card is [number]", startMs: 100, endMs: 900 } },
      {
        event: "transcript.segment",
        callId,
        segment: { sequence: 1, speaker: "caller", text: "My card is [card number].", startMs: 1100, endMs: 1900, confidence: 0.9, redactions: 1, createdAt: NOW.toISOString(), agentTurn: null },
      },
    ]);
    assert.deepEqual((await repository.findAfter(callId, 0, 10)).map((s) => s.text), ["My card is [card number]."]);
  });

  it("finals are stored in speaking order even when an earlier write is slower", async () => {
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    const started: string[] = [];
    const { callId, repository, service } = await setUp((inner) =>
      Object.assign(Object.create(inner) as InMemoryTranscriptRepository, {
        append: async (input: NewTranscriptSegment) => {
          started.push(input.text);
          if (input.text === "sentence 1") await firstHeld; // the first write is slow
          return inner.append(input);
        },
      }),
    );
    for (let i = 1; i <= 3; i += 1) service.handleSttEvent(callId, final(i, `sentence ${i}`));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, ["sentence 1"], "the next write waits for the one before it");
    releaseFirst();
    await service.settle();
    assert.deepEqual(
      (await repository.findAfter(callId, 0, 10)).map((s) => [s.sequence, s.text]),
      [
        [1, "sentence 1"],
        [2, "sentence 2"],
        [3, "sentence 3"],
      ],
    );
  });

  it("a failed write is logged with a reason code (never the text) and the next final is still stored", async () => {
    let failNext = true;
    const { callId, service, published } = await setUp(
      (inner) =>
        Object.assign(Object.create(inner) as InMemoryTranscriptRepository, {
          append: async (input: NewTranscriptSegment) => {
            if (failNext) {
              failNext = false;
              throw new Error("database is down");
            }
            return inner.append(input);
          },
        }),
    );
    const output = await captureOutput(async () => {
      service.handleSttEvent(callId, final(1, "Secret words one."));
      service.handleSttEvent(callId, final(2, "Secret words two."));
      await service.settle();
    });
    assert.ok(output.includes("Transcript segment not stored") && output.includes("UNEXPECTED_ERROR"));
    assert.ok(!output.includes("Secret words"), "transcript text never reaches the logs");
    assert.deepEqual(
      published.map((message) => (message.event === "transcript.segment" ? [message.segment.sequence, message.segment.text] : null)),
      [[1, "Secret words two."]],
    );
  });

  it("text longer than the column is cut to 4000 characters", async () => {
    const { callId, repository, service } = await setUp();
    service.handleSttEvent(callId, final(1, "word ".repeat(1000)));
    await service.settle();
    assert.equal((await repository.findAfter(callId, 0, 1))[0]?.text.length, 4000);
  });

  it("the cut comes after redaction: markers longer than what they hide still fit the column (strict)", async () => {
    const { callId, repository, service } = await setUp(undefined, "strict");
    service.handleSttEvent(callId, final(1, "1234 x ".repeat(571))); // 3997 characters → 571 × "[number] x " (6281)
    await service.settle();
    const [stored] = await repository.findAfter(callId, 0, 1);
    assert.equal(stored?.text.length, 4000);
    assert.ok(stored?.text.startsWith("[number] x [number] x"));
    assert.ok(!/\d/.test(stored?.text ?? ""));
  });

  it("never cuts a character in half (surrogate pair at the limit)", async () => {
    const { callId, repository, service } = await setUp();
    service.handleSttEvent(callId, final(1, `${"a".repeat(3999)}😀 more`));
    await service.settle();
    assert.equal((await repository.findAfter(callId, 0, 1))[0]?.text, "a".repeat(3999));
  });

  it("interim times are whole milliseconds, like the stored finals", async () => {
    const { callId, service, published } = await setUp();
    service.handleSttEvent(callId, { type: "transcript", segment: 1, isFinal: false, text: "hello", startMs: 100.4, endMs: 912.5, confidence: 0.8 });
    assert.deepEqual(published[0], { event: "transcript.interim", interim: { callId, segment: 1, speaker: "caller", text: "hello", startMs: 100, endMs: 913 } });
  });
});

describe("TranscriptService.recordLiveAccess: the live channel is audited too, fail closed", () => {
  it("records who followed which call; unknown call → false and no row; a failed audit refuses (503), never subscribes", async () => {
    let failAudit = false;
    const { callId, repository, service } = await setUp((inner) =>
      Object.assign(Object.create(inner) as InMemoryTranscriptRepository, {
        logAccess: async (entry: Parameters<InMemoryTranscriptRepository["logAccess"]>[0]) => {
          if (failAudit) throw new Error("database is down");
          return inner.logAccess(entry);
        },
      }),
    );
    assert.equal(await service.recordLiveAccess(callId, staff), true);
    assert.deepEqual((await repository.findAccess(callId)).map((row) => row.actorId), ["reception-1"]);
    assert.equal(await service.recordLiveAccess("6f1d3c8e-2b7a-4c1e-9f00-000000000000", staff), false);
    failAudit = true;
    await assert.rejects(service.recordLiveAccess(callId, staff), (error: unknown) => error instanceof AppError && error.code === "SERVICE_UNAVAILABLE");
    assert.equal((await repository.findAccess(callId)).length, 1);
  });

  it("the channel rule: staff/admin, then the audit; without an audit hook transcript channels are refused", async () => {
    const config = loadConfig({ NODE_ENV: "test" });
    const audited: string[] = [];
    const authorize = createChannelAuthorizer(config, {
      auditTranscriptSubscribe: (id) => {
        audited.push(id);
        return Promise.resolve(true);
      },
    });
    const channel = `calls.transcript.${"a".repeat(8)}-aaaa-4aaa-8aaa-${"a".repeat(12)}`;
    assert.equal(await authorize({ id: "d", roles: ["doctor"], method: "mock" }, channel), false);
    assert.deepEqual(audited, [], "no audit row for a refused role");
    assert.equal(await authorize(staff, channel), true);
    assert.equal(audited.length, 1);
    assert.equal(await createChannelAuthorizer(config)(staff, channel), false);
  });
});

describe("TranscriptService.read: audited, fail closed", () => {
  it("records the read (who, which call; no text) before returning; pages with afterSequence", async () => {
    const { callId, repository, service } = await setUp();
    for (let i = 1; i <= 3; i += 1) service.handleSttEvent(callId, final(i, `line ${i}`));
    await service.settle();

    const page = await service.read(callId.toUpperCase(), { afterSequence: 0, limit: 2 }, staff);
    assert.deepEqual(page.items.map((s) => s.text), ["line 1", "line 2"]);
    assert.equal(page.hasMore, true);
    assert.equal(page.nextAfterSequence, 2);
    assert.equal(page.retentionDays, 30);
    const last = await service.read(callId, { afterSequence: 2, limit: 2 }, staff);
    assert.deepEqual({ items: last.items.map((s) => s.sequence), hasMore: last.hasMore, next: last.nextAfterSequence }, { items: [3], hasMore: false, next: 3 });
    const empty = await service.read(callId, { afterSequence: 3, limit: 2 }, staff);
    assert.equal(empty.nextAfterSequence, 3);

    const audit = await repository.findAccess(callId);
    assert.equal(audit.length, 3);
    assert.deepEqual(audit[0], { callId, actorId: "reception-1", actorRoles: ["staff"], requestId: null, accessedAt: NOW.toISOString() });
  });

  it("unknown call → 404 (nothing audited); audit failure → nothing returned", async () => {
    const { repository, service } = await setUp();
    const unknown = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
    await assert.rejects(service.read(unknown, { afterSequence: 0, limit: 10 }, staff), (error: unknown) => error instanceof AppError && error.statusCode === 404);
    assert.deepEqual(await repository.findAccess(unknown), []);

    let read = false;
    const failing = await setUp((inner) =>
      Object.assign(Object.create(inner) as InMemoryTranscriptRepository, {
        logAccess: async () => {
          throw new Error("audit table unavailable");
        },
        findAfter: async () => {
          read = true;
          return [];
        },
      }),
    );
    await assert.rejects(failing.service.read(failing.callId, { afterSequence: 0, limit: 10 }, staff), /audit table unavailable/);
    assert.equal(read, false, "the transcript is not even read when the audit fails");
  });
});

describe("Card numbers read in groups over several finals (step 6.3)", () => {
  it("redactCardsAcross joins digit groups across finals (punctuation at the edges allowed), only for Luhn-valid 13-19 digits", () => {
    assert.deepEqual(redactCardsAcross(["My card is 4111 1111", "1111 1111."]), [
      { text: "My card is [card number]", redactions: 1 },
      { text: "[card number].", redactions: 1 },
    ]);
    assert.deepEqual(redactCardsAcross(["4111", "1111,", "1111", "1111 thanks"]).map((r) => r.text), ["[card number]", "[card number],", "[card number]", "[card number] thanks"]);
    // One final with commas between the groups (the per-final pattern only allows spaces and hyphens).
    assert.deepEqual(redactCardsAcross(["It's 4111, 1111, 1111, 1111."]), [{ text: "It's [card number].", redactions: 1 }]);
    // Not a card: fails Luhn, too short, or words between the groups.
    assert.deepEqual(redactCardsAcross(["4111 1111", "1111 1112"]).map((r) => r.redactions), [0, 0]);
    assert.deepEqual(redactCardsAcross(["My number is 01711", "000111"]).map((r) => r.redactions), [0, 0]);
    assert.deepEqual(redactCardsAcross(["4111 1111 and", "1111 1111"]).map((r) => r.redactions), [0, 0]);
    assert.equal(endsWithDigits("ends 4111."), true);
    assert.equal(endsWithDigits("4111 thanks"), false);
    assert.equal(startsWithDigits(" 1111"), true);
    assert.equal(startsWithDigits("and 1111"), false);
  });

  it("a final ending in digits waits for the next; the whole run is stored redacted, in order", async () => {
    const { callId, repository, service, published } = await setUp();
    service.handleSttEvent(callId, final(1, "My card is 4111 1111"));
    service.handleSttEvent(callId, final(2, "1111 1111."));
    service.handleSttEvent(callId, final(3, "Can I pay at the clinic?"));
    await service.settle(callId);
    assert.deepEqual(
      (await repository.findAfter(callId, 0, 10)).map((s) => [s.sequence, s.text, s.redactions]),
      [
        [1, "My card is [card number]", 1],
        [2, "[card number].", 1],
        [3, "Can I pay at the clinic?", 0],
      ],
    );
    // Nothing unredacted was ever broadcast either.
    assert.equal(JSON.stringify(published).includes("4111"), false);
  });

  it("a held final is stored when the next final does not continue the number, or after CARD_HOLD_MS, or when the call settles", async () => {
    await withFakeTime(async (clock) => {
      const { callId, repository, service } = await setUp();
      service.handleSttEvent(callId, final(1, "Born 1985"));
      service.handleSttEvent(callId, final(2, "and I need Tuesday"));
      await clock.advance(1);
      assert.deepEqual((await repository.findAfter(callId, 0, 10)).map((s) => s.text), ["Born 1985", "and I need Tuesday"]);

      service.handleSttEvent(callId, final(3, "Room 12"));
      await clock.advance(CARD_HOLD_MS - 1);
      assert.equal((await repository.findAfter(callId, 2, 10)).length, 0);
      await clock.advance(1);
      assert.deepEqual((await repository.findAfter(callId, 2, 10)).map((s) => s.text), ["Room 12"]);

      service.handleSttEvent(callId, final(4, "My number is 4111"));
      await clock.run(service.settle(callId));
      assert.deepEqual((await repository.findAfter(callId, 3, 10)).map((s) => s.text), ["My number is 4111"]);
    });
  });
});

describe("TranscriptService.recordAgentReply: the agent's words in the transcript (step 6.6)", () => {
  const turn: AgentTurnRecord = { kind: "model", greeting: false, outcome: "answered", guardrail: null, tools: [], firstTextMs: 640, totalMs: 1300, handoff: null };

  it("stored as an agent segment at the caller's end time, with its turn record; broadcast like a final", async () => {
    const { callId, repository, service, published } = await setUp();
    service.recordAgentReply(callId, { text: "Dr Omar Faruk can see you on Tuesday.", atMs: 2400.6, turn });
    service.recordAgentReply(callId, { text: "   ", atMs: 2500, turn });
    await service.settle(callId);
    const stored = await repository.findAfter(callId, 0, 10);
    assert.deepEqual(stored.map((s) => [s.speaker, s.text, s.startMs, s.endMs, s.confidence]), [["agent", "Dr Omar Faruk can see you on Tuesday.", 2401, 2401, null]]);
    assert.deepEqual(stored[0]?.agentTurn, turn);
    assert.equal(published.length, 1);
    assert.deepEqual(published[0]?.event === "transcript.segment" ? published[0].segment.agentTurn : undefined, turn);
  });

  it("a card number read in groups stays redacted when the agent answers between the groups (the reply waits behind the run)", async () => {
    const { callId, repository, service } = await setUp();
    service.handleSttEvent(callId, final(1, "My card is 4111 1111"));
    service.recordAgentReply(callId, { text: "Please go on.", atMs: 2000, turn });
    service.handleSttEvent(callId, final(2, "1111 1111."));
    service.handleSttEvent(callId, final(3, "That is all."));
    await service.settle(callId);
    assert.deepEqual(
      (await repository.findAfter(callId, 0, 10)).map((s) => [s.sequence, s.speaker, s.text, s.redactions]),
      [
        [1, "caller", "My card is [card number]", 1],
        [2, "caller", "[card number].", 1],
        [3, "agent", "Please go on.", 0],
        [4, "caller", "That is all.", 0],
      ],
    );
  });

  it("a held run is released with its waiting replies by the hold timer or the call's end; the agent's own words are redacted too", async () => {
    await withFakeTime(async (clock) => {
      const { callId, repository, service } = await setUp();
      service.handleSttEvent(callId, final(1, "My number is 4111"));
      service.recordAgentReply(callId, { text: "I can't take 4111 1111 1111 1111 on the phone.", atMs: 2000, turn });
      await clock.advance(CARD_HOLD_MS);
      assert.deepEqual(
        (await repository.findAfter(callId, 0, 10)).map((s) => [s.speaker, s.text, s.redactions]),
        [
          ["caller", "My number is 4111", 0],
          ["agent", "I can't take [card number] on the phone.", 1],
        ],
      );
      service.handleSttEvent(callId, final(2, "Room 12"));
      service.recordAgentReply(callId, { text: "Thank you.", atMs: 4000, turn });
      await clock.run(service.settle(callId));
      assert.deepEqual((await repository.findAfter(callId, 2, 10)).map((s) => s.text), ["Room 12", "Thank you."]);
    });
  });
});
