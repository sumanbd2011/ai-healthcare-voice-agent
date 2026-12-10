/**
 * Phase 6.4: the Ollama adapter against a fake Ollama server replaying RECORDED answers
 * (fixtures/ollama). No model runs here.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";

import { z } from "zod";

import { startFakeOllama, ollamaFixture, type FakeOllama, type FakeOllamaReply } from "../helpers/fake-ollama.js";
import { getLoggableConfig, loadConfig } from "../../src/config/index.js";
import { ConfigValidationError } from "../../src/config/env-reader.js";
import { createDependencies } from "../../src/dependencies.js";
import { Conversation } from "../../src/modules/conversation/conversation.js";
import { ConversationEngine } from "../../src/modules/conversation/conversation-engine.js";
import { createLlmProvider } from "../../src/modules/conversation/llm/llm-provider.factory.js";
import { LlmError, type LlmEvent, type LlmRequest } from "../../src/modules/conversation/llm/llm.types.js";
import { createOllamaHealthCheck, createOllamaLlmProvider } from "../../src/modules/conversation/llm/ollama/ollama-llm.provider.js";
import { defineTool, ToolRegistry } from "../../src/modules/conversation/tools/tool-registry.js";
import { TimeoutError } from "../../src/utils/async.js";

const MODEL = "qwen3:4b-instruct";
const RECORDED_REPLY = "We have Dr. Omar Faruk for skin problems. He is currently accepting new patients.";

const issues = (env: Record<string, string>): string[] => {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigValidationError) return [...error.issues];
    throw error;
  }
};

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

describe("Ollama configuration", () => {
  it("defaults, the private-URL rule, names; loggable without the path", () => {
    const config = loadConfig({ NODE_ENV: "test", LLM_PROVIDER: "ollama" });
    assert.deepEqual(config.agent.llm.ollama, { url: "http://127.0.0.1:11434", model: MODEL, keepAlive: "30m" });
    // A CPU model needs longer turns (a tool round measured ~20 s); an explicit value still wins.
    assert.equal(config.agent.llm.turnTimeoutMs, 60_000);
    assert.equal(loadConfig({ NODE_ENV: "test" }).agent.llm.turnTimeoutMs, 20_000);
    assert.equal(loadConfig({ NODE_ENV: "test", LLM_PROVIDER: "ollama", LLM_TURN_TIMEOUT_MS: "30000" }).agent.llm.turnTimeoutMs, 30_000);
    assert.equal(loadConfig({ NODE_ENV: "test" }).agent.llm.ollama, null);
    assert.deepEqual((getLoggableConfig(config)["agent"] as Record<string, unknown>)["ollama"], { host: "127.0.0.1:11434", model: MODEL, keepAlive: "30m" });
    // Allowed in production (a local model costs nothing and keeps the conversation on the machine).
    assert.equal(issues({ NODE_ENV: "test", LLM_PROVIDER: "ollama", OLLAMA_URL: "https://llm.clinic.example" }).length, 0);
    for (const url of ["http://192.168.1.20:11434", "http://127.0.0.1:11434/api", "ftp://127.0.0.1", "http://user:pw@localhost:11434", "not a url"]) {
      assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "ollama", OLLAMA_URL: url }).some((issue) => issue.startsWith("OLLAMA_URL")), url);
    }
    assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "ollama", OLLAMA_MODEL: "qwen3 4b" }).some((issue) => issue.startsWith("OLLAMA_MODEL")));
    assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "ollama", OLLAMA_KEEP_ALIVE: "forever" }).some((issue) => issue.startsWith("OLLAMA_KEEP_ALIVE")));
    assert.ok(issues({ NODE_ENV: "test", LLM_PROVIDER: "ollama", LLM_LANGUAGE: "bn" }).some((issue) => issue.includes('LLM_LANGUAGE "bn" is not supported')));
  });

  it("the factory builds the adapter and the composition root adds a language-model readiness check", () => {
    const config = loadConfig({ NODE_ENV: "test", LLM_PROVIDER: "ollama" });
    assert.equal(createLlmProvider(config.agent.llm)?.name, "ollama");
    assert.deepEqual(createDependencies(config).healthChecks.map((check) => check.name), ["language-model"]);
  });
});

describe("Ollama adapter (recorded answers, fake server)", () => {
  let fake: FakeOllama;
  const provider = () => createOllamaLlmProvider({ url: fake.url, model: MODEL, keepAlive: "30m" });

  before(async () => {
    fake = await startFakeOllama();
  });
  after(() => fake.close());

  it("sends one streaming chat request: model, think off, temperature 0, num_predict, keep_alive, mapped messages and tools", async () => {
    fake.script = [{ lines: ollamaFixture("text-after-tool") }];
    fake.requests.length = 0;
    await collect(
      provider().stream(
        request({
          messages: [
            { role: "system", content: "S" },
            { role: "user", content: "U" },
            { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "find_doctors", arguments: { specialization: "dermatology" } }] },
            { role: "tool", toolCallId: "call_1", name: "find_doctors", content: '{"doctors":[]}' },
            { role: "assistant", content: "Anything else?", toolCalls: [] },
          ],
          tools: [{ name: "find_doctors", description: "Finds doctors.", parameters: { type: "object", properties: {}, additionalProperties: false } }],
        }),
      ),
    );
    assert.deepEqual(fake.requests[0], {
      model: MODEL,
      stream: true,
      think: false,
      keep_alive: "30m",
      options: { temperature: 0, num_predict: 120 },
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "U" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", function: { name: "find_doctors", arguments: { specialization: "dermatology" } } }] },
        { role: "tool", tool_name: "find_doctors", tool_call_id: "call_1", content: '{"doctors":[]}' },
        { role: "assistant", content: "Anything else?" },
      ],
      tools: [{ type: "function", function: { name: "find_doctors", description: "Finds doctors.", parameters: { type: "object", properties: {}, additionalProperties: false } } }],
    });
  });

  it("a recorded tool call: the call (Ollama's id, arguments as an object), then done = tool-calls with the counts", async () => {
    fake.script = [{ lines: ollamaFixture("tool-call") }];
    assert.deepEqual(await collect(provider().stream(request())), [
      { type: "tool-call", call: { id: "se8MfIzWdWiWNmi6H8MluPq3gFHiIFf0", name: "find_doctors", arguments: { specialization: "dermatology" } } },
      { type: "done", finishReason: "tool-calls", usage: { inputTokens: 183, outputTokens: 24 } },
    ]);
  });

  it("a recorded reply, every line cut across two TCP writes: the text pieces in order, then done = stop", async () => {
    fake.script = [{ lines: ollamaFixture("text-after-tool"), splitLines: true }];
    const events = await collect(provider().stream(request()));
    const text = events.flatMap((event) => (event.type === "text" ? [event.text] : []));
    assert.equal(text.join(""), RECORDED_REPLY);
    assert.equal(text.length, 18);
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "stop", usage: { inputTokens: 239, outputTokens: 19 } });
  });

  it("done_reason length → finishReason length; a call without an id gets one", async () => {
    fake.script = [
      { lines: [{ message: { content: "Cut" } }, { message: { content: "" }, done: true, done_reason: "length", prompt_eval_count: 5, eval_count: 1 }] },
    ];
    const events = await collect(provider().stream(request()));
    assert.deepEqual(events.at(-1), { type: "done", finishReason: "length", usage: { inputTokens: 5, outputTokens: 1 } });
    fake.script = [{ lines: [{ message: { content: "", tool_calls: [{ function: { name: "clinic_info", arguments: {} } }] }, done: true, done_reason: "stop" }] }];
    const [call] = await collect(provider().stream(request()));
    assert.ok(call?.type === "tool-call" && /^ollama_\d+$/.test(call.call.id));
  });

  it("failures become coded LlmErrors and never carry Ollama's text", async () => {
    const cases: [FakeOllamaReply, string][] = [
      [{ status: 404 }, "provider-rejected"],
      [{ status: 400 }, "provider-rejected"],
      [{ status: 500 }, "provider-unavailable"],
      [{ raw: "not json\n" }, "bad-response"],
      [{ lines: [{ message: { content: "Half" } }] }, "bad-response"], // ended without done
      [{ lines: [{ message: { content: "Half" } }, { error: "model runner crashed: private details" }] }, "provider-unavailable"],
      [{ lines: [{ done: "yes" }] }, "bad-response"],
    ];
    for (const [reply, code] of cases) {
      fake.script = [reply];
      const error = await failureOf(provider().stream(request()));
      assert.equal(error.code, code, JSON.stringify(reply));
      assert.equal(error.message.includes("private"), false);
    }
    const nobody = createOllamaLlmProvider({ url: `http://127.0.0.1:${String(await closedPort())}`, model: MODEL, keepAlive: "30m" });
    assert.equal((await failureOf(nobody.stream(request()))).code, "provider-unavailable");
  });

  it("the turn's signal: aborted vs timeout; a consumer that stops early makes the request go away", async () => {
    fake.script = [{ lines: [{ message: { content: "Thinking" } }], hang: true }];
    const barge = new AbortController();
    const stream = provider().stream(request({ signal: barge.signal }));
    const iterator = stream[Symbol.asyncIterator]();
    assert.deepEqual((await iterator.next()).value, { type: "text", text: "Thinking" });
    barge.abort();
    await assert.rejects(iterator.next(), (error) => error instanceof LlmError && error.code === "aborted");

    const slow = new AbortController();
    const timed = provider().stream(request({ signal: slow.signal }));
    const timedIterator = timed[Symbol.asyncIterator]();
    await timedIterator.next();
    slow.abort(new TimeoutError(1000));
    await assert.rejects(timedIterator.next(), (error) => error instanceof LlmError && error.code === "timeout");

    const before = fake.abandoned;
    fake.script = [{ lines: ollamaFixture("text-after-tool"), lineDelayMs: 20 }];
    for await (const event of provider().stream(request())) {
      if (event.type === "text") break; // e.g. the output guard stopped the turn
    }
    await until(() => fake.abandoned > before);
  });

  it("through the engine: recorded tool call → our tool → recorded reply; the tool result goes back with its call id", async () => {
    fake.script = [{ lines: ollamaFixture("tool-call") }, { lines: ollamaFixture("text-after-tool") }];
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
    const result = await engine.respond(new Conversation({ callId: "c-ollama", prompt: { version: "t", text: "You are a clinic receptionist." } }), "Which doctors do you have for skin problems?");
    assert.deepEqual([result.outcome, result.text, result.rounds], ["answered", RECORDED_REPLY, 2]);
    assert.deepEqual(result.usage, { inputTokens: 183 + 239, outputTokens: 24 + 19 });
    const second = fake.requests[1]?.["messages"] as Record<string, unknown>[];
    assert.deepEqual(second.at(-1), {
      role: "tool",
      tool_name: "find_doctors",
      tool_call_id: "se8MfIzWdWiWNmi6H8MluPq3gFHiIFf0",
      content: '{"doctors":[{"name":"Dr. Omar Faruk","acceptingNewPatients":true}]}',
    });
  });

  it("warm-up (prefill): the system prompt + tools, one token, nothing added to the conversation", async () => {
    fake.script = [{ lines: [{ message: { content: "Hello" }, done: true, done_reason: "length", prompt_eval_count: 2629, eval_count: 1 }] }];
    fake.requests.length = 0;
    const tools = new ToolRegistry([defineTool({ name: "clinic_info", description: "Clinic facts.", parameters: z.strictObject({}), execute: async () => ({}) })]);
    const engine = new ConversationEngine({ provider: provider(), tools, language: "en", maxOutputTokens: 120, maxToolRounds: 2, turnTimeoutMs: 10_000 });
    const conversation = new Conversation({ callId: "c-warm", prompt: { version: "t", text: "You are a clinic receptionist." } });
    conversation.addUser("Earlier words");
    const ms = await engine.prefill(conversation);
    assert.ok(ms >= 0);
    const body = fake.requests[0] ?? {};
    assert.deepEqual(body["messages"], [{ role: "system", content: "You are a clinic receptionist." }]);
    assert.deepEqual(body["options"], { temperature: 0, num_predict: 1 });
    assert.deepEqual((body["tools"] as { function: { name: string } }[]).map((tool) => tool.function.name), ["clinic_info"]);
    assert.equal(conversation.messages.length, 2);
  });

  it("readiness: the model is installed; missing model, refused connection", async () => {
    const check = createOllamaHealthCheck({ url: fake.url, model: MODEL });
    await check.check();
    const missing = createOllamaHealthCheck({ url: fake.url, model: "qwen3:8b" });
    const error = await missing.check().then(() => null, (failure: unknown) => failure);
    assert.equal(missing.describeFailure?.(error), "MODEL_MISSING");
    // A model pulled without a tag is listed as "<name>:latest".
    fake.models = ["llama3:latest"];
    await createOllamaHealthCheck({ url: fake.url, model: "llama3" }).check();
    fake.models = [MODEL];
    const refused = createOllamaHealthCheck({ url: `http://127.0.0.1:${String(await closedPort())}`, model: MODEL });
    const refusal = await refused.check().then(() => null, (failure: unknown) => failure);
    assert.equal(refused.describeFailure?.(refusal), "CONNECTION_REFUSED");
  });
});
