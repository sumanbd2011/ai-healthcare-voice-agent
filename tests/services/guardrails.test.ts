/**
 * Phase 6.3: guardrails. Emergency words in, medical advice / payment requests out, per-call limits,
 * handoff hold. All text is fictional.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { z } from "zod";

import { captureOutput } from "../helpers/capture-output.js";
import { loadConfig } from "../../src/config/index.js";
import { createDependencies } from "../../src/dependencies.js";
import type { CallLimitsConfig } from "../../src/interfaces/app-config.interface.js";
import { Conversation } from "../../src/modules/conversation/conversation.js";
import { ConversationEngine, type TurnResult } from "../../src/modules/conversation/conversation-engine.js";
import type { LlmEvent, LlmProvider } from "../../src/modules/conversation/llm/llm.types.js";
import { createSimulatedLlmProvider } from "../../src/modules/conversation/llm/simulated-llm.provider.js";
import { CallAgent, HOLD_REPLY, LIMIT_REPLY } from "../../src/modules/conversation/receptionist/call-agent.js";
import { CallSession } from "../../src/modules/conversation/receptionist/call-session.js";
import {
  EMERGENCY_REPLY,
  MEDICAL_ADVICE_REPLY,
  PAYMENT_DETAILS_REPLY,
  receptionistOutputGuard,
  soundsLikeEmergency,
} from "../../src/modules/conversation/receptionist/guardrails.js";
import { createCallAgent, createReceptionistToolDeps } from "../../src/modules/conversation/receptionist/receptionist.factory.js";
import { defineTool, ToolRegistry } from "../../src/modules/conversation/tools/tool-registry.js";

const CALL_ID = "c0000000-0000-4000-8000-000000000063";
const PROMPT = { version: "test-v1", text: "Test receptionist." };
const NO_LIMITS: CallLimitsConfig = { maxTurns: 100, maxTokens: 1_000_000, maxCostUsd: 0, maxDurationMs: 3_600_000 };
const FREE = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

/** A provider that answers every request with `text` and reports `usage` (counts requests). */
function fixedProvider(text: string, usage = { inputTokens: 600, outputTokens: 20 }): LlmProvider & { requests: number } {
  const provider = {
    name: "simulated" as const,
    languages: ["en"],
    requests: 0,
    async *stream(): AsyncIterable<LlmEvent> {
      provider.requests += 1;
      yield { type: "text", text };
      yield { type: "done", finishReason: "stop", usage };
    },
  };
  return provider;
}

function engineWith(provider: LlmProvider, tools?: ToolRegistry) {
  return new ConversationEngine({
    provider,
    ...(tools === undefined ? {} : { tools }),
    language: "en",
    maxOutputTokens: 256,
    maxToolRounds: 3,
    turnTimeoutMs: 20_000,
    outputGuard: receptionistOutputGuard,
  });
}

interface AgentSetup {
  limits?: CallLimitsConfig;
  pricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number };
  clock?: () => number;
}

function agentWith(provider: LlmProvider, { limits = NO_LIMITS, pricing = FREE, clock = () => 0 }: AgentSetup = {}) {
  const session = new CallSession({ callId: CALL_ID, callerPhone: null });
  const conversation = new Conversation({ callId: CALL_ID, prompt: PROMPT });
  const agent = new CallAgent({ engine: engineWith(provider), session, conversation, limits, pricing, clock });
  return { agent, session, conversation };
}

describe("Guardrail rules", () => {
  it("emergency words, as speech-to-text writes them", () => {
    for (const text of [
      "My father has chest pain",
      "she cant breathe",
      "He can’t breathe properly",
      "my son is unconscious",
      "there's a lot of bleeding and it won't stop bleeding",
      "I think she's having a stroke",
      "I want to kill myself",
      "my throat is closing",
      "the baby is choking",
      "I took an overdose",
    ]) {
      assert.equal(soundsLikeEmergency(text), true, text);
    }
    for (const text of ["I'd like to book a check-up", "Can I change my appointment to Tuesday", "my chest x-ray results", "I need a repeat prescription"]) {
      assert.equal(soundsLikeEmergency(text), false, text);
    }
  });

  it("the output guard stops doses, medicine instructions, diagnoses and requests for payment details", () => {
    const code = (sentence: string) => receptionistOutputGuard(sentence)?.code ?? null;
    for (const sentence of ["Take 500 mg twice a day.", "You can take two tablets of paracetamol.", "Try ibuprofen for the pain.", "You probably have the flu.", "It sounds like an infection."]) {
      assert.equal(code(sentence), "medical-advice", sentence);
    }
    for (const sentence of ["Could you read me your card number?", "What's the CVV on the back?", "Please give me your bank account details."]) {
      assert.equal(code(sentence), "payment-details", sentence);
    }
    for (const sentence of [
      "You're booked with Dr. Nadia Hossain on Tuesday 8 January at 10:30.",
      "Can I have your full name and date of birth?",
      "Please don't share card details, payment is made at the clinic.",
      "Dr. Hossain has 3 free slots on Monday.",
      "Please bring your medications to the appointment.",
      "That sounds like a good plan.",
    ]) {
      assert.equal(code(sentence), null, sentence);
    }
    assert.equal(receptionistOutputGuard("Take 2 pills.")?.replacement, MEDICAL_ADVICE_REPLY);
    assert.equal(receptionistOutputGuard("What is your card number?")?.replacement, PAYMENT_DETAILS_REPLY);
  });
});

describe("ConversationEngine with an output guard", () => {
  it("speaks a sentence at a time (titles do not end a sentence); a guarded sentence is never said", async () => {
    const provider = createSimulatedLlmProvider({
      script: [{ text: "You're booked with Dr. Hossain on Tuesday. Take 500 mg of paracetamol twice a day. See you then." }],
    });
    const conversation = new Conversation({ callId: CALL_ID, prompt: PROMPT });
    const pieces: string[] = [];
    let result: TurnResult | undefined;
    const output = await captureOutput(async () => {
      result = await engineWith(provider).respond(conversation, "Thanks", { onText: (piece) => pieces.push(piece) });
    });
    assert.deepEqual(pieces, ["You're booked with Dr. Hossain on Tuesday. ", MEDICAL_ADVICE_REPLY]);
    assert.equal(result?.outcome, "blocked");
    assert.equal(result?.guardrail, "medical-advice");
    // The history holds what was said, not what the model wrote.
    assert.equal(conversation.messages.at(-1)?.content, `You're booked with Dr. Hossain on Tuesday. ${MEDICAL_ADVICE_REPLY}`);
    assert.match(output, /"outcome":"blocked","errorCode":null,"guardrail":"medical-advice"/);
    assert.equal(output.includes("500 mg"), false);
  });

  it("a guarded sentence in a tool round: its tool calls are never run", async () => {
    let ran = 0;
    const tools = new ToolRegistry([
      defineTool({
        name: "book",
        description: "Books.",
        parameters: z.strictObject({}),
        execute: async () => {
          ran += 1;
          return { ok: true };
        },
      }),
    ]);
    const provider = createSimulatedLlmProvider({ script: [{ text: "What is your card number?", toolCalls: [{ name: "book", arguments: {} }] }] });
    const conversation = new Conversation({ callId: CALL_ID, prompt: PROMPT });
    const result = await engineWith(provider, tools).respond(conversation, "Book me in");
    assert.equal(result.outcome, "blocked");
    assert.equal(result.text, PAYMENT_DETAILS_REPLY);
    assert.equal(ran, 0);
    assert.equal(conversation.messages.some((message) => message.role === "assistant" && message.toolCalls.length > 0), false);
  });

  it("without a guard the pieces stream as before; the last sentence without a final space is still checked", async () => {
    const plain = new ConversationEngine({ provider: createSimulatedLlmProvider({ script: [{ text: "One two three." }] }), language: "en", maxOutputTokens: 256, maxToolRounds: 1, turnTimeoutMs: 20_000 });
    const pieces: string[] = [];
    await plain.respond(new Conversation({ callId: CALL_ID, prompt: PROMPT }), "Hi", { onText: (piece) => pieces.push(piece) });
    assert.deepEqual(pieces, ["One two ", "three."]);
    const guarded = await engineWith(createSimulatedLlmProvider({ script: [{ text: "Fine. Take 2 pills" }] })).respond(new Conversation({ callId: CALL_ID, prompt: PROMPT }), "Hi");
    assert.equal(guarded.text, `Fine. ${MEDICAL_ADVICE_REPLY}`);
  });
});

describe("CallAgent: per-call guardrails", () => {
  it("an emergency gets the fixed 999 reply and a handoff without asking the model; later turns hold", async () => {
    const provider = fixedProvider("How can I help?");
    const { agent, session, conversation } = agentWith(provider);
    const said: string[] = [];
    const turn = await agent.respond("My husband has chest pain and is sweating", { onText: (piece) => said.push(piece) });
    assert.deepEqual([turn.kind, turn.text, said], ["emergency", EMERGENCY_REPLY, [EMERGENCY_REPLY]]);
    assert.match(EMERGENCY_REPLY, /call 999 now/);
    assert.equal(session.handoff?.reason, "emergency");
    assert.equal(provider.requests, 0);
    const next = await agent.respond("Hello?");
    assert.deepEqual([next.kind, next.text], ["held", HOLD_REPLY]);
    // An emergency after the handoff still gets the 999 line.
    assert.equal((await agent.respond("he is not breathing")).kind, "emergency");
    assert.equal(provider.requests, 0);
    assert.equal(conversation.messages.filter((message) => message.role === "user").length, 3);
  });

  it("turn limit: the turn that reaches it finishes, the next one hands over", async () => {
    const provider = fixedProvider("Sure.");
    const { agent, session } = agentWith(provider, { limits: { ...NO_LIMITS, maxTurns: 2 } });
    await agent.greet();
    assert.equal((await agent.respond("one")).kind, "model");
    assert.equal((await agent.respond("two")).kind, "model");
    const third = await agent.respond("three");
    assert.deepEqual([third.kind, third.limit, third.text], ["limit", "turns", LIMIT_REPLY]);
    assert.equal(session.handoff?.reason, "limit-reached");
    assert.equal(provider.requests, 3); // greeting + two turns
    assert.equal((await agent.respond("four")).kind, "held");
  });

  it("token, cost and duration limits", async () => {
    const tokens = agentWith(fixedProvider("Sure.", { inputTokens: 600, outputTokens: 0 }), { limits: { ...NO_LIMITS, maxTokens: 1000 } });
    await tokens.agent.respond("a");
    await tokens.agent.respond("b"); // 1200 now
    assert.equal((await tokens.agent.respond("c")).limit, "tokens");

    // $1000 per million input tokens: 600 tokens = $0.60.
    const cost = agentWith(fixedProvider("Sure.", { inputTokens: 600, outputTokens: 0 }), { limits: { ...NO_LIMITS, maxCostUsd: 0.5 }, pricing: { inputUsdPerMillion: 1000, outputUsdPerMillion: 0 } });
    await cost.agent.respond("a");
    assert.ok(Math.abs(cost.agent.usage.costUsd - 0.6) < 1e-9);
    assert.equal((await cost.agent.respond("b")).limit, "cost");

    let now = 0;
    const duration = agentWith(fixedProvider("Sure."), { limits: { ...NO_LIMITS, maxDurationMs: 60_000 }, clock: () => now });
    assert.equal((await duration.agent.respond("a")).kind, "model");
    now = 60_000;
    assert.equal((await duration.agent.respond("b")).limit, "duration");
  });

  it("a cost limit of 0 means no cost limit (local and simulated models cost nothing)", async () => {
    const { agent } = agentWith(fixedProvider("Sure."), { limits: { ...NO_LIMITS, maxCostUsd: 0 } });
    for (const text of ["a", "b", "c"]) assert.equal((await agent.respond(text)).kind, "model");
  });

  it("the call summary logs counts, money and guardrail codes, never words", async () => {
    const { agent } = agentWith(fixedProvider("Take 2 pills."), { pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6 } });
    const output = await captureOutput(async () => {
      await agent.respond("What should I take for my migraine?");
      await agent.respond("My wife collapsed");
      agent.logSummary();
    });
    assert.match(output, /Agent call finished.*"turns":1,"usageInput":600,"usageOutput":20,"costUsd":0.000102,"guardrails":\["medical-advice","emergency"\],"handoff":"emergency","verified":false/);
    for (const word of ["migraine", "collapsed", "pills"]) assert.equal(output.includes(word), false, word);
  });

  it("createCallAgent wires prompt, tools, guard and limits from the config", async () => {
    const config = loadConfig({ NODE_ENV: "test", AGENT_MAX_TURNS: "1" });
    const deps = createDependencies(config);
    const handoffs: string[] = [];
    const agent = createCallAgent({
      config,
      provider: createSimulatedLlmProvider(),
      tools: createReceptionistToolDeps(config, deps),
      call: { id: CALL_ID, fromNumber: "+15550100123" },
      onHandoff: (handoff) => handoffs.push(handoff.reason),
    });
    assert.equal(agent.session.callerPhone, "+15550100123");
    assert.match((await agent.greet()).text, /Hello, thank you for calling/);
    assert.equal((await agent.respond("I'd like to book an appointment")).kind, "model");
    assert.equal((await agent.respond("Tuesday please")).limit, "turns");
    assert.deepEqual(handoffs, ["limit-reached"]);
  });
});
