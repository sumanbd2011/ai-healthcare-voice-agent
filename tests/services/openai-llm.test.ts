/**
 * Phase 6.5: the OpenAI (Chat Completions) adapter against a fake OpenAI-compatible server.
 * Fixtures (fixtures/openai): two RECORDED from Ollama's OpenAI-compatible endpoint (real wire data,
 * not OpenAI itself) and two HAND-BUILT from OpenAI's documented chunk schema. No account, no model.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";

import { z } from "zod";

import { captureOutput } from "../helpers/capture-output.js";
import { openAiFixture, startFakeOpenAi, type FakeOpenAi, type FakeOpenAiReply } from "../helpers/fake-openai.js";
import { getLoggableConfig, loadConfig } from "../../src/config/index.js";
import { ConfigValidationError } from "../../src/config/env-reader.js";
import { createDependencies } from "../../src/dependencies.js";
import { Conversation } from "../../src/modules/conversation/conversation.js";
import { ConversationEngine } from "../../src/modules/conversation/conversation-engine.js";
import { createLlmProvider } from "../../src/modules/conversation/llm/llm-provider.factory.js";
import { LlmError, type LlmEvent, type LlmRequest } from "../../src/modules/conversation/llm/llm.types.js";
import { createOpenAiHealthCheck, createOpenAiLlmProvider } from "../../src/modules/conversation/llm/openai/openai-llm.provider.js";
import { defineTool, ToolRegistry } from "../../src/modules/conversation/tools/tool-registry.js";
import { TimeoutError } from "../../src/utils/async.js";

const MODEL = "gpt-example";
/** Fictional, for tests only (long enough for the config rule). */
const KEY = "sk-test-0000000000000000000000000000";
const RECORDED_ID = "SGdzVbAT3seFsT9OgasUOe60wf3qrdBv";
const RECORDED_REPLY =
  "We have Dr. Omar Faruk, who specializes in dermatology and is currently accepting new patients for skin problems. You can schedule an appointment with him.";

const issues = (env: Record<string, string>): string[] => {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigValidationError) return [...error.issues];
    throw error;
  }
};
const OPENAI_ENV = { NODE_ENV: "test", LLM_PROVIDER: "openai", OPENAI_API_KEY: KEY, OPENAI_MODEL: MODEL };

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const request = (overrides: Partial<LlmRequest> = {}): LlmRequest => ({
  messages: [
    { role: "system", content: "You are a clinic receptionist on the phone." },
    { role: "user", content: "Which doctors do you have for skin problems?" },
  ],
  tools: [],
  language: "en",
  maxOutputTokens: 120,
  ...overrides,
});

async function collect(stream: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function failureOf(stream: AsyncIterable<LlmEvent>): Promise<LlmError> {
  try {
    await collect(stream);
  } catch (error) {
    assert.ok(error instanceof LlmError, String(error));
    return error;
  }
  assert.fail("expected an LlmError");
}

async function until(condition: () => boolean, ms = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > ms) assert.fail("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const textOf = (events: LlmEvent[]) => events.flatMap((event) => (event.type === "text" ? [event.text] : []));

describe("OpenAI configuration", () => {
  it("key and model required, defaults, the private-URL rule; the key never in the loggable config", () => {
    const config = loadConfig(OPENAI_ENV);
    assert.deepEqual(config.agent.llm.openai, { apiKey: KEY, baseUrl: "https://api.openai.com/v1", model: MODEL, temperature: 0 });
    assert.equal(config.agent.llm.turnTimeoutMs, 20_000);
    assert.equal(loadConfig({ NODE_ENV: "test" }).agent.llm.openai, null);
    const loggable = JSON.stringify(getLoggableConfig(config));
    assert.equal(loggable.includes(KEY), false);
    assert.deepEqual((getLoggableConfig(config)["agent"] as Record<string, unknown>)["openai"], { host: "api.openai.com", model: MODEL, temperature: 0 });

    assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "openai", OPENAI_MODEL: MODEL }).some((issue) => issue.startsWith("OPENAI_API_KEY is required")));
    assert.ok(issues({ ...OPENAI_ENV, OPENAI_API_KEY: "short" }).some((issue) => issue.startsWith("OPENAI_API_KEY must be at least")));
    assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "openai", OPENAI_API_KEY: KEY }).some((issue) => issue.startsWith("OPENAI_MODEL is required")));
    assert.ok(issues({ ...OPENAI_ENV, OPENAI_MODEL: "gpt 4" }).some((issue) => issue.startsWith("OPENAI_MODEL")));
    // No issue ever repeats the key.
    assert.equal(issues({ ...OPENAI_ENV, OPENAI_API_KEY: "short", OPENAI_BASE_URL: "http://example.com/v1" }).join(" ").includes("short"), false);

    // A compatible local server (Ollama's /v1) over loopback http; anything else needs https.
    assert.equal(issues({ ...OPENAI_ENV, OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" }).length, 0);
    assert.equal(issues({ ...OPENAI_ENV, NODE_ENV: "production", OPENAI_BASE_URL: "https://llm.clinic.example/v1" }).filter((issue) => issue.includes("OPENAI")).length, 0);
    for (const url of ["http://192.168.1.20:11434/v1", "https://api.openai.com/v1?x=1", "https://user:pw@api.openai.com/v1", "ftp://api.openai.com", "not a url"]) {
      assert.ok(issues({ ...OPENAI_ENV, OPENAI_BASE_URL: url }).some((issue) => issue.startsWith("OPENAI_BASE_URL")), url);
    }
    // Reasoning models accept only their default temperature: "default" = not sent.
    assert.equal(loadConfig({ ...OPENAI_ENV, OPENAI_TEMPERATURE: "default" }).agent.llm.openai?.temperature, null);
    assert.equal(loadConfig({ ...OPENAI_ENV, OPENAI_TEMPERATURE: "0.3" }).agent.llm.openai?.temperature, 0.3);
    assert.ok(issues({ ...OPENAI_ENV, OPENAI_TEMPERATURE: "3" }).some((issue) => issue.startsWith("OPENAI_TEMPERATURE")));
    assert.ok(issues({ ...OPENAI_ENV, LLM_LANGUAGE: "bn" }).some((issue) => issue.includes('LLM_LANGUAGE "bn" is not supported')));
  });

  it("the factory builds the adapter and the composition root adds a language-model readiness check", () => {
    const config = loadConfig(OPENAI_ENV);
    assert.equal(createLlmProvider(config.agent.llm)?.name, "openai");
    assert.deepEqual(createDependencies(config).healthChecks.map((check) => check.name), ["language-model"]);
  });
});

describe("OpenAI adapter (fake server: recorded + documented-shape answers)", () => {
  let fake: FakeOpenAi;
  const provider = (temperature: number | null = 0) => createOpenAiLlmProvider({ baseUrl: fake.url, apiKey: KEY, model: MODEL, temperature });

  before(async () => {
    fake = await startFakeOpenAi();
  });
  after(() => fake.close());

  it("sends one streaming request: key in the header only, store false, usage on, no obfuscation, max_completion_tokens, mapped messages and tools", async () => {
    fake.script = [{ events: openAiFixture("ollama-compat-text-after-tool") }];
    fake.requests.length = 0;
    fake.authorizations.length = 0;
    fake.paths.length = 0;
    await collect(
      provider().stream(
        request({
          messages: [
            { role: "system", content: "S" },
            { role: "user", content: "U" },
            { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "find_doctors", arguments: { specialization: "dermatology" } }] },
            { role: "tool", toolCallId: "call_1", name: "find_doctors", content: '{"doctors":[]}' },
            { role: "assistant", content: "Let me check.", toolCalls: [{ id: "call_2", name: "clinic_info", arguments: "{not json" }] },
            { role: "tool", toolCallId: "call_2", name: "clinic_info", content: '{"error":"invalid_arguments"}' },
            { role: "assistant", content: "Anything else?", toolCalls: [] },
          ],
          tools: [{ name: "find_doctors", description: "Finds doctors.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
        }),
      ),
    );
    assert.deepEqual(fake.paths, ["/v1/chat/completions"]);
    assert.deepEqual(fake.authorizations, [`Bearer ${KEY}`]);
    assert.deepEqual(fake.requests[0], {
      model: MODEL,
      stream: true,
      stream_options: { include_usage: true, include_obfuscation: false },
      store: false,
      max_completion_tokens: 120,
      temperature: 0,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "U" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "find_doctors", arguments: '{"specialization":"dermatology"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: '{"doctors":[]}' },
        // Arguments the model wrote as broken JSON go back exactly as written.
        { role: "assistant", content: "Let me check.", tool_calls: [{ id: "call_2", type: "function", function: { name: "clinic_info", arguments: "{not json" } }] },
        { role: "tool", tool_call_id: "call_2", content: '{"error":"invalid_arguments"}' },
        { role: "assistant", content: "Anything else?" },
      ],
      tools: [{ type: "function", function: { name: "find_doctors", description: "Finds doctors.", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
    });
    // OPENAI_TEMPERATURE=default: the field is not sent at all.
    fake.requests.length = 0;
    await collect(provider(null).stream(request()));
    assert.equal("temperature" in (fake.requests[0] ?? {}), false);
  });

  it("recorded (Ollama /v1): a whole tool call in one delta, then done = tool-calls with the usage chunk's counts", async () => {
    fake.script = [{ events: openAiFixture("ollama-compat-tool-call") }];
    assert.deepEqual(await collect(provider().stream(request())), [
      { type: "tool-call", call: { id: RECORDED_ID, name: "find_doctors", arguments: { specialization: "dermatology" } } },
      { type: "done", finishReason: "tool-calls", usage: { inputTokens: 183, outputTokens: 24 } },
    ]);
  });

  it("recorded (Ollama /v1), every event cut across two TCP writes, CRLF lines: the text pieces in order, then done = stop", async () => {
    fake.script = [{ events: openAiFixture("ollama-compat-text-after-tool"), splitEvents: true, crlf: true }];
    const events = await collect(provider().stream(request()));
    assert.equal(textOf(events).join(""), RECORDED_REPLY);
    assert.equal(textOf(events).length, 31);
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "stop", usage: { inputTokens: 251, outputTokens: 32 } });
  });

  it("documented shape: two interleaved tool calls in pieces are assembled by index (id and name from the first piece)", async () => {
    fake.script = [{ events: openAiFixture("documented-split-tool-calls"), splitEvents: true }];
    assert.deepEqual(await collect(provider().stream(request())), [
      { type: "tool-call", call: { id: "call_handbuilt_a", name: "find_doctors", arguments: { specialization: "dermatology" } } },
      { type: "tool-call", call: { id: "call_handbuilt_b", name: "clinic_info", arguments: {} } },
      { type: "done", finishReason: "tool-calls", usage: { inputTokens: 2650, outputTokens: 41 } },
    ]);
  });

  it("documented shape: finish_reason length; a refusal is said; comments and other SSE fields are ignored", async () => {
    fake.script = [{ events: openAiFixture("documented-text-length") }];
    const events = await collect(provider().stream(request()));
    assert.equal(textOf(events).join(""), "Dr Hossain has a free time on Tuesday at half past");
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "length", usage: { inputTokens: 2702, outputTokens: 12 } });

    fake.script = [
      {
        raw: ": keep-alive comment\n\nevent: message\nid: 7\n",
        events: [
          { choices: [{ index: 0, delta: { role: "assistant", content: null, refusal: "I can't help with that." }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          "[DONE]",
        ],
      },
    ];
    // No usage chunk (allowed when a stream is cut short): zero counts, still done.
    assert.deepEqual(await collect(provider().stream(request())), [
      { type: "text", text: "I can't help with that." },
      { type: "done", finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
  });

  it("odd but survivable: unreadable argument JSON is passed on as text (the registry rejects it); a call without an id gets one; no [DONE] after the finish", async () => {
    fake.script = [
      {
        events: [
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "clinic_info", arguments: '{"broken' } }] }, finish_reason: "tool_calls" }] },
        ],
      },
    ];
    const [call, done] = await collect(provider().stream(request()));
    assert.ok(call?.type === "tool-call" && /^openai_\d+$/.test(call.call.id));
    assert.equal(call.call.arguments, '{"broken');
    assert.deepEqual(done, { type: "done", finishReason: "tool-calls", usage: { inputTokens: 0, outputTokens: 0 } });
  });

  it("failures become coded LlmErrors and never carry OpenAI's text", async () => {
    const quota = { error: { message: "You exceeded your current quota: private details", type: "insufficient_quota", param: null, code: "insufficient_quota" } };
    const rate = { error: { message: "Rate limit reached for requests: private details", type: "requests", param: null, code: "rate_limit_exceeded" } };
    const cases: [FakeOpenAiReply, string, string][] = [
      [{ status: 401 }, "provider-rejected", "HTTP_401"],
      [{ status: 403 }, "provider-rejected", "HTTP_403"],
      [{ status: 404 }, "provider-rejected", "HTTP_404"],
      [{ status: 400 }, "provider-rejected", "HTTP_400"],
      [{ status: 429, errorBody: quota }, "provider-rejected", "QUOTA"],
      [{ status: 429, errorBody: rate }, "provider-unavailable", "HTTP_429"],
      [{ status: 429, errorBody: "not json" }, "provider-unavailable", "HTTP_429"],
      [{ status: 500 }, "provider-unavailable", "HTTP_500"],
      [{ status: 503 }, "provider-unavailable", "HTTP_503"],
      [{ raw: "data: not json\n\n" }, "bad-response", "NOT_JSON"],
      [{ events: [{ choices: "nope" }] }, "bad-response", "UNEXPECTED_EVENT"],
      [{ events: [{ choices: [{ index: 0, delta: { content: "Half" }, finish_reason: null }] }] }, "bad-response", "NO_FINISH"],
      [{ events: [{ choices: [{ index: 0, delta: { content: "Half" }, finish_reason: null }] }, "[DONE]"] }, "bad-response", "NO_FINISH"],
      [{ events: [{ choices: [{ index: 0, delta: { content: "Half" }, finish_reason: null }] }, { error: { message: "model crashed: private details" } }] }, "provider-unavailable", "STREAM_ERROR"],
      [{ events: [{ choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }, "[DONE]"] }, "provider-rejected", "CONTENT_FILTER"],
      [{ events: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, finish_reason: "tool_calls" }] }] }, "bad-response", "TOOL_CALL_WITHOUT_NAME"],
    ];
    for (const [reply, code, detail] of cases) {
      fake.script = [reply];
      const error = await failureOf(provider().stream(request()));
      assert.deepEqual([error.code, error.detail], [code, detail], JSON.stringify(reply));
      assert.equal(error.message.includes("private"), false);
      assert.equal(error.message.includes(KEY), false);
    }
    const nobody = createOpenAiLlmProvider({ baseUrl: `http://127.0.0.1:${String(await closedPort())}/v1`, apiKey: KEY, model: MODEL, temperature: 0 });
    const unreachable = await failureOf(nobody.stream(request()));
    assert.deepEqual([unreachable.code, unreachable.detail], ["provider-unavailable", "UNREACHABLE"]);
  });

  it("the turn's signal: aborted vs timeout; a consumer that stops early makes the request go away", async () => {
    const first = { choices: [{ index: 0, delta: { content: "Thinking" }, finish_reason: null }] };
    fake.script = [{ events: [first], hang: true }];
    const barge = new AbortController();
    const iterator = provider().stream(request({ signal: barge.signal }))[Symbol.asyncIterator]();
    assert.deepEqual((await iterator.next()).value, { type: "text", text: "Thinking" });
    barge.abort();
    await assert.rejects(iterator.next(), (error) => error instanceof LlmError && error.code === "aborted");

    const slow = new AbortController();
    const timedIterator = provider().stream(request({ signal: slow.signal }))[Symbol.asyncIterator]();
    await timedIterator.next();
    slow.abort(new TimeoutError(1000));
    await assert.rejects(timedIterator.next(), (error) => error instanceof LlmError && error.code === "timeout");

    const before = fake.abandoned;
    fake.script = [{ events: openAiFixture("ollama-compat-text-after-tool"), eventDelayMs: 20 }];
    for await (const event of provider().stream(request())) {
      if (event.type === "text") break; // e.g. the output guard stopped the turn: generation (and billing) stops
    }
    await until(() => fake.abandoned > before);
  });

  it("through the engine: recorded tool call → our tool → recorded reply; the result goes back with its call id; the log has counts only", async () => {
    fake.script = [{ events: openAiFixture("ollama-compat-tool-call") }, { events: openAiFixture("ollama-compat-text-after-tool") }];
    fake.requests.length = 0;
    const tools = new ToolRegistry([
      defineTool({
        name: "find_doctors",
        description: "Finds doctors by specialization.",
        parameters: z.strictObject({ specialization: z.enum(["dermatology", "cardiology"]) }),
        execute: async ({ specialization }) => ({ doctors: specialization === "dermatology" ? [{ name: "Dr. Omar Faruk", acceptingNewPatients: true }] : [] }),
      }),
    ]);
    const engine = new ConversationEngine({ provider: provider(), tools, language: "en", maxOutputTokens: 120, maxToolRounds: 2, turnTimeoutMs: 10_000 });
    const log = await captureOutput(async () => {
      const result = await engine.respond(new Conversation({ callId: "c-openai", prompt: { version: "t", text: "You are a clinic receptionist." } }), "Which doctors do you have for skin problems?");
      assert.deepEqual([result.outcome, result.text, result.rounds], ["answered", RECORDED_REPLY, 2]);
      assert.deepEqual(result.usage, { inputTokens: 183 + 251, outputTokens: 24 + 32 });
      const content = '{"doctors":[{"name":"Dr. Omar Faruk","acceptingNewPatients":true}]}';
      assert.deepEqual(result.toolCalls.map((call) => [call.name, call.ok, call.resultChars]), [["find_doctors", true, content.length]]);
      const second = fake.requests[1]?.["messages"] as Record<string, unknown>[];
      assert.deepEqual(second.at(-2), {
        role: "assistant",
        content: null,
        tool_calls: [{ id: RECORDED_ID, type: "function", function: { name: "find_doctors", arguments: '{"specialization":"dermatology"}' } }],
      });
      assert.deepEqual(second.at(-1), { role: "tool", tool_call_id: RECORDED_ID, content });
    });
    assert.ok(log.includes('"provider":"openai"') && log.includes('"toolResultChars":'), log);
    for (const secret of [KEY, "Omar", "skin", "dermatology"]) assert.equal(log.includes(secret), false, secret);
  });

  it("readiness: GET <base>/models/<model> with the key; unknown model, refused connection", async () => {
    fake.paths.length = 0;
    fake.authorizations.length = 0;
    fake.models = [MODEL, "qwen3:4b-instruct"];
    await createOpenAiHealthCheck({ baseUrl: fake.url, apiKey: KEY, model: MODEL }).check();
    // ":" stays readable in the path (a compatible server's "name:tag").
    await createOpenAiHealthCheck({ baseUrl: fake.url, apiKey: KEY, model: "qwen3:4b-instruct" }).check();
    assert.deepEqual(fake.paths, [`/v1/models/${MODEL}`, "/v1/models/qwen3:4b-instruct"]);
    assert.deepEqual(fake.authorizations, [`Bearer ${KEY}`, `Bearer ${KEY}`]);
    const missing = createOpenAiHealthCheck({ baseUrl: fake.url, apiKey: KEY, model: "gpt-unknown" });
    assert.equal(missing.describeFailure?.(await missing.check().then(() => null, (failure: unknown) => failure)), "MODEL_MISSING");
    const refused = createOpenAiHealthCheck({ baseUrl: `http://127.0.0.1:${String(await closedPort())}/v1`, apiKey: KEY, model: MODEL });
    assert.equal(refused.describeFailure?.(await refused.check().then(() => null, (failure: unknown) => failure)), "CONNECTION_REFUSED");
  });
});
