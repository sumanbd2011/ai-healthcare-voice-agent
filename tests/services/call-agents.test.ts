/**
 * Step 6.6: the receptionist on live calls, in text mode. `CallAgents` is driven like the call's
 * speech-to-text handler drives it (start → hear finals → finish), over the in-memory call and
 * transcript stores and the fictional golden clinic. Fictional people and numbers only.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { loadConfig } from "../../src/config/index.js";
import { createGoldenWorld, GOLDEN_NOW } from "../../src/modules/conversation/evaluation/golden-world.js";
import { LlmError, type LlmProvider, type LlmRequest } from "../../src/modules/conversation/llm/llm.types.js";
import { createSimulatedLlmProvider, receptionistRules, type SimulatedLlmScript } from "../../src/modules/conversation/llm/simulated-llm.provider.js";
import { CallAgents } from "../../src/modules/conversation/receptionist/call-agents.js";
import { HOLD_REPLY } from "../../src/modules/conversation/receptionist/call-agent.js";
import { EMERGENCY_REPLY } from "../../src/modules/conversation/receptionist/guardrails.js";
import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import type { SttEvent } from "../../src/modules/speech/stt/stt.types.js";
import { InMemoryCallRepository, type CallEntity } from "../../src/modules/telephony/call.repository.js";
import { InMemoryTranscriptRepository } from "../../src/modules/telephony/transcripts/transcript.repository.js";
import { TranscriptService } from "../../src/modules/telephony/transcripts/transcript.service.js";

const GREETING = "Hello, thank you for calling. How can I help you today?";
const UNKNOWN_CALL = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

const final = (segment: number, text: string): SttEvent => ({
  type: "transcript",
  segment,
  isFinal: true,
  text,
  startMs: segment * 3000,
  endMs: segment * 3000 + 1500,
  confidence: 0.9,
});

/** The simulated model behind a gate: while held, each request waits (abortable) before it answers. */
function gatedProvider(script: SimulatedLlmScript = receptionistRules) {
  const inner = createSimulatedLlmProvider({ script });
  const requests: LlmRequest[] = [];
  let gate: { promise: Promise<void>; open: () => void } | null = null;
  const waitAtGate = (signal: AbortSignal | undefined): Promise<void> => {
    if (gate === null) return Promise.resolve();
    const held = gate.promise;
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) return reject(new LlmError("aborted"));
      signal?.addEventListener("abort", () => reject(new LlmError("aborted")), { once: true });
      void held.then(resolve);
    });
  };
  const provider: LlmProvider = {
    name: "simulated",
    languages: inner.languages,
    async *stream(request) {
      requests.push(request);
      await waitAtGate(request.signal);
      yield* inner.stream(request);
    },
  };
  return {
    provider,
    requests,
    lastCallerWords: (index: number) => requests[index]?.messages.filter((m) => m.role === "user").at(-1)?.content,
    hold() {
      let open = () => {};
      const promise = new Promise<void>((resolve) => (open = resolve));
      gate = { promise, open };
    },
    release() {
      gate?.open();
      gate = null;
    },
  };
}

async function setUp(script?: SimulatedLlmScript, now: () => Date = () => GOLDEN_NOW, handoffWrite?: Promise<void>) {
  const config = loadConfig({ NODE_ENV: "test" });
  const world = await createGoldenWorld();
  const calls = new InMemoryCallRepository(new InMemoryPatientRepository());
  const { call } = await calls.upsertInbound({
    callSid: `CA${"b".repeat(32)}`,
    accountSid: `AC${"1".repeat(32)}`,
    direction: "inbound",
    fromNumber: "+15555550142",
    toNumber: "+15555550100",
    status: "in-progress",
    patientId: null,
    callerMatch: "none",
    startedAt: GOLDEN_NOW.toISOString(),
    streamTokenHash: "0".repeat(64),
    streamTokenExpiresAt: GOLDEN_NOW.toISOString(),
  });
  const repository = new InMemoryTranscriptRepository(calls, { retentionMs: 30 * 86_400_000 });
  const transcripts = new TranscriptService({ repository, calls, publish: () => {}, redaction: "standard", retentionDays: 30, now });
  const model = gatedProvider(script);
  const changed: CallEntity[] = [];
  const agents = new CallAgents({
    config,
    provider: model.provider,
    tools: world.tools,
    calls: {
      findById: (id) => calls.findById(id),
      recordHandoff: async (id, handoff) => {
        await handoffWrite;
        return calls.recordHandoff(id, handoff);
      },
    },
    transcripts,
    onCallChanged: (changedCall) => changed.push(changedCall),
    now,
  });
  /** What the call's STT handler does with a caller final: store it, then let the agent hear it. */
  const callerSays = (event: SttEvent) => {
    transcripts.handleSttEvent(call.id, event);
    agents.hear(call.id, event);
  };
  const settle = async () => {
    await agents.whenIdle(call.id);
    await transcripts.settle(call.id);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const segments = () => repository.findAfter(call.id, 0, 100);
  return { callId: call.id, calls, agents, model, changed, callerSays, settle, segments };
}

describe("CallAgents: the receptionist on live calls, text mode (step 6.6)", () => {
  it("greets when the stream starts: an agent segment at 0 ms with its turn record (greeting, model, answered)", async () => {
    const { callId, agents, settle, segments } = await setUp();
    agents.start(callId);
    agents.start(callId); // a second start is ignored
    await settle();
    const [greeting, ...rest] = await segments();
    assert.deepEqual(rest, []);
    assert.equal(greeting?.speaker, "agent");
    assert.equal(greeting?.text, GREETING);
    assert.deepEqual([greeting?.startMs, greeting?.endMs, greeting?.confidence], [0, 0, null]);
    assert.deepEqual({ ...greeting?.agentTurn, firstTextMs: 0, totalMs: 0 }, {
      kind: "model",
      greeting: true,
      outcome: "answered",
      guardrail: null,
      tools: [],
      firstTextMs: 0,
      totalMs: 0,
      handoff: null,
    });
    assert.equal(agents.size, 1);
  });

  it("answers each caller final after it, at the final's end time; interims and empty finals are not answered", async () => {
    const { callId, agents, model, callerSays, settle, segments } = await setUp();
    agents.start(callId);
    await settle();
    callerSays({ type: "transcript", segment: 1, isFinal: false, text: "I would", startMs: 3000, endMs: 3400, confidence: 0.5 });
    callerSays(final(1, "I would like to book an appointment."));
    agents.hear(callId, final(2, "   "));
    await settle();
    const all = await segments();
    assert.deepEqual(all.map((s) => s.speaker), ["agent", "caller", "agent"]);
    assert.equal(all[1]?.text, "I would like to book an appointment.");
    assert.equal(all[2]?.startMs, 4500);
    assert.equal(all[2]?.agentTurn?.greeting, false);
    assert.equal(model.requests.length, 2, "greeting + one answer");
  });

  it("an agent line is placed where its words were ready: a slow greeting after what the caller said meanwhile", async () => {
    let clock = GOLDEN_NOW.getTime();
    const { callId, agents, model, callerSays, settle, segments } = await setUp(undefined, () => new Date(clock));
    model.hold();
    agents.start(callId);
    await new Promise((resolve) => setImmediate(resolve));
    callerSays(final(1, "Hello, is anyone there?")); // 3000-4500 ms, while the model loads
    clock += 7_700;
    model.release();
    await settle();
    assert.deepEqual(
      (await segments()).map((s) => [s.speaker, s.startMs]),
      [
        ["caller", 3000],
        ["agent", 7700],
        ["agent", 7700],
      ],
    );
  });

  it("finals heard while a turn runs are answered together, once, in order", async () => {
    const { callId, agents, model, callerSays, settle, segments } = await setUp();
    agents.start(callId);
    await settle();
    model.hold();
    callerSays(final(1, "Hello."));
    await new Promise((resolve) => setImmediate(resolve));
    callerSays(final(2, "I need a dermatologist."));
    callerSays(final(3, "Next week if possible."));
    model.release();
    await settle();
    assert.equal(model.requests.length, 3);
    assert.equal(model.lastCallerWords(1), "Hello.");
    assert.equal(model.lastCallerWords(2), "I need a dermatologist. Next week if possible.");
    assert.deepEqual((await segments()).map((s) => s.speaker), ["agent", "caller", "caller", "caller", "agent", "agent"]);
  });

  it("records the tools a turn ran, by name and code only (a refusal keeps its code)", async () => {
    const { callId, agents, callerSays, settle, segments } = await setUp([
      { text: GREETING },
      { toolCalls: [{ name: "find_doctors", arguments: { specialization: "dermatology" } }, { name: "list_my_appointments", arguments: {} }] },
      { text: "Dr Omar Faruk is our dermatologist. To check your appointments I need your name and date of birth." },
    ]);
    agents.start(callId);
    await settle();
    callerSays(final(1, "Who is your skin doctor, and when is my appointment?"));
    await settle();
    const reply = (await segments()).at(-1);
    assert.equal(reply?.speaker, "agent");
    assert.deepEqual(reply?.agentTurn?.tools, [
      { name: "find_doctors", ok: true, code: null },
      { name: "list_my_appointments", ok: false, code: "not_verified" },
    ]);
    assert.equal(JSON.stringify(reply?.agentTurn).includes("dermatology"), false, "no arguments or results in the record");
  });

  it("an emergency: the fixed reply (model not asked), the handoff recorded on the call once and broadcast; later lines get the hold reply", async () => {
    const { callId, calls, agents, model, changed, callerSays, settle, segments } = await setUp();
    agents.start(callId);
    await settle();
    const logs = await captureOutput(async () => {
      callerSays(final(1, "My father has chest pain and is very pale."));
      await settle();
      callerSays(final(2, "Hello? Are you there?"));
      await settle();
    });
    assert.equal(model.requests.length, 1, "only the greeting asked the model");
    const [, , emergency, , held] = await segments();
    assert.equal(emergency?.text, EMERGENCY_REPLY);
    assert.deepEqual([emergency?.agentTurn?.kind, emergency?.agentTurn?.outcome, emergency?.agentTurn?.handoff], ["emergency", null, "emergency"]);
    assert.equal(held?.text, HOLD_REPLY);
    assert.deepEqual([held?.agentTurn?.kind, held?.agentTurn?.handoff], ["held", null]);
    assert.deepEqual((await calls.findById(callId))?.handoff, { reason: "emergency", at: GOLDEN_NOW.toISOString() });
    assert.equal(changed.length, 1);
    assert.equal(changed[0]?.handoff?.reason, "emergency");
    assert.match(logs, /Call handed to staff/);
    assert.equal(/chest pain|Are you there|stay on the line/i.test(logs), false, "no words of the call in the logs");
  });

  it("finish aborts the turn in progress and drops what was not answered; then the agent is gone", async () => {
    const { callId, agents, model, callerSays, settle, segments } = await setUp();
    agents.start(callId);
    await settle();
    model.hold();
    callerSays(final(1, "I would like to book an appointment."));
    await new Promise((resolve) => setImmediate(resolve));
    callerSays(final(2, "With Dr Hossain."));
    await agents.finish(callId);
    model.release();
    await settle();
    assert.equal(model.requests.length, 2, "the second final was never sent");
    assert.deepEqual((await segments()).map((s) => s.speaker), ["agent", "caller", "caller"], "the aborted turn said nothing");
    assert.equal(agents.size, 0);
    callerSays(final(3, "Hello?"));
    await settle();
    assert.deepEqual((await segments()).map((s) => s.speaker), ["agent", "caller", "caller", "caller"], "stored, but not answered after the end");
    assert.equal(model.requests.length, 2);
  });

  it("an emergency said while a slow turn runs stops that turn: the emergency reply comes at once", async () => {
    const { callId, agents, model, callerSays, settle, segments } = await setUp();
    agents.start(callId);
    await settle();
    model.hold();
    callerSays(final(1, "I would like to book an appointment."));
    await new Promise((resolve) => setImmediate(resolve));
    callerSays(final(2, "Wait, my father has chest pain and is very pale."));
    await settle(); // the gate is still closed: only the abort can end the slow turn
    model.release();
    assert.equal(model.requests.length, 2, "the emergency was not sent to the model");
    const lines = await segments();
    assert.deepEqual(lines.map((s) => s.speaker), ["agent", "caller", "caller", "agent"], "the aborted turn said nothing");
    assert.equal(lines.at(-1)?.text, EMERGENCY_REPLY);
  });

  it("the model hears card and ID numbers redacted (joined across finals answered together); the date of birth stays", async () => {
    const { callId, agents, model, callerSays, settle } = await setUp();
    agents.start(callId);
    await settle();
    callerSays(final(1, "My card is 4111 1111 1111 1111 and my ID is 123-45-6789."));
    await settle();
    assert.equal(model.lastCallerWords(1), "My card is [card number] and my ID is [ID number].");
    model.hold();
    callerSays(final(2, "I was born on 5 March 1985."));
    await new Promise((resolve) => setImmediate(resolve));
    callerSays(final(3, "Card 4111 1111"));
    callerSays(final(4, "1111 1111."));
    model.release();
    await settle();
    assert.equal(model.lastCallerWords(2), "I was born on 5 March 1985.");
    assert.equal(model.lastCallerWords(3), "Card [card number] [card number].");
  });

  it("finish waits for the handoff write (shutdown must not close the pool under it)", async () => {
    let allowWrite = () => {};
    const write = new Promise<void>((resolve) => (allowWrite = resolve));
    const { callId, calls, agents, callerSays, settle } = await setUp(undefined, undefined, write);
    agents.start(callId);
    await settle();
    callerSays(final(1, "My father has chest pain and is very pale."));
    await agents.whenIdle(callId);
    let finished = false;
    const finishing = agents.finish(callId).then(() => (finished = true));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    allowWrite();
    await finishing;
    assert.equal((await calls.findById(callId))?.handoff?.reason, "emergency");
  });

  it("warmUp loads the shared prompt prefix once (system message + tools, 1 token, nothing stored); a failure is logged by code, never thrown", async () => {
    const { agents, model, segments } = await setUp();
    assert.equal(typeof (await agents.warmUp()), "number");
    assert.equal(model.requests.length, 1);
    assert.deepEqual(model.requests[0]?.messages.map((m) => m.role), ["system"]);
    assert.equal(model.requests[0]?.maxOutputTokens, 1);
    assert.ok((model.requests[0]?.tools.length ?? 0) > 0);
    assert.deepEqual(await segments(), []);
    assert.equal(agents.size, 0);

    const failing = await setUp([{ error: "provider-unavailable" }]);
    let result: number | null = 0;
    const logs = await captureOutput(async () => {
      result = await failing.agents.warmUp();
    });
    assert.equal(result, null);
    assert.match(logs, /Voice agent warm-up failed.*"code":"provider-unavailable"/);
  });

  it("an unknown call: no agent words, no error; finishAll ends every agent", async () => {
    const { callId, agents, model, settle, segments } = await setUp();
    agents.start(UNKNOWN_CALL);
    agents.hear(UNKNOWN_CALL, final(1, "Hello?"));
    await agents.whenIdle(UNKNOWN_CALL);
    assert.equal(model.requests.length, 0);
    agents.start(callId);
    await settle();
    assert.equal((await segments()).length, 1);
    await agents.finishAll();
    assert.equal(agents.size, 0);
  });
});
