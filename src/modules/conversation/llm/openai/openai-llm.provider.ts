import { z } from "zod";

import type { HealthCheck } from "../../../../interfaces/system.interface.js";
import { isAbortError } from "../../../../utils/async.js";
import { abortCode, readLines } from "../http-stream.js";
import { LLM_PROVIDER_LANGUAGES } from "../llm.constants.js";
import { LlmError, type LlmEvent, type LlmFinishReason, type LlmMessage, type LlmProvider, type LlmRequest, type LlmToolCall } from "../llm.types.js";

export type FetchFunction = typeof fetch;

export interface OpenAiOptions {
  /** OPENAI_BASE_URL, e.g. https://api.openai.com/v1 (requests go to <base>/chat/completions). */
  baseUrl: string;
  /** OPENAI_API_KEY: sent only in the Authorization header, never logged or put in a URL. */
  apiKey: string;
  /** OPENAI_MODEL (decision D10: chosen at 9.4 by measured latency and price). */
  model: string;
  /** OPENAI_TEMPERATURE; null = not sent (reasoning models accept only their default). */
  temperature: number | null;
  fetch?: FetchFunction;
}

/**
 * One `data:` event of the streamed Chat Completions answer (a `chat.completion.chunk`), read
 * loosely: only what we use, extra fields ignored. Documented shape (developers.openai.com, Chat
 * Completions streaming events): `choices[].delta` carries `content` / `refusal` / `tool_calls[]`
 * pieces; a tool call's pieces share an `index` (id and name usually only in the first one, the
 * `arguments` JSON text cut anywhere); `finish_reason` is null until the last choice chunk; with
 * `stream_options.include_usage` one more chunk with empty `choices` carries `usage`; `[DONE]` ends.
 */
const toolCallDeltaSchema = z.looseObject({
  index: z.number().int().min(0).max(63),
  id: z.string().nullish(),
  function: z.looseObject({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});
const chunkSchema = z.looseObject({
  choices: z
    .array(
      z.looseObject({
        delta: z
          .looseObject({ content: z.string().nullish(), refusal: z.string().nullish(), tool_calls: z.array(toolCallDeltaSchema).nullish() })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z.looseObject({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() }).nullish(),
  error: z.unknown().optional(),
});

/** 429 codes/types that mean "no money or quota left": retrying will not help (OpenAI error-codes guide). */
const QUOTA_ERRORS: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
]);
const errorBodySchema = z.looseObject({ error: z.looseObject({ type: z.string().nullish(), code: z.string().nullish() }) });

/** The arguments the model wrote (JSON text). Unreadable JSON is passed on as text: the tool registry rejects it and tells the model. */
function parseArguments(text: string): unknown {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Our messages → Chat Completions messages (tool call arguments travel as JSON text). */
function toOpenAiMessage(message: LlmMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    case "assistant":
      if (message.toolCalls.length === 0) return { role: "assistant", content: message.content };
      return {
        role: "assistant",
        content: message.content === "" ? null : message.content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments) },
        })),
      };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

/**
 * Status → error. 401/403/404/400 = our key, model or request is wrong (retrying will not help);
 * 408/409/429/5xx = try again later, except a 429 whose code says the quota or spend limit is used
 * up (fixed codes from OpenAI's guide; the message text itself is never read or passed on).
 */
async function statusError(response: Response): Promise<LlmError> {
  const { status } = response;
  if (status === 429) {
    const body = errorBodySchema.safeParse(await response.json().catch(() => null));
    const code = body.success ? (body.data.error.code ?? body.data.error.type ?? "") : "";
    const type = body.success ? (body.data.error.type ?? "") : "";
    if (QUOTA_ERRORS.has(code) || QUOTA_ERRORS.has(type)) return new LlmError("provider-rejected", "QUOTA");
    return new LlmError("provider-unavailable", "HTTP_429");
  }
  await response.body?.cancel().catch(() => undefined);
  const transient = status === 408 || status === 409 || status >= 500;
  return new LlmError(!transient && status >= 400 && status < 500 ? "provider-rejected" : "provider-unavailable", `HTTP_${String(status)}`);
}

function joinUrl(base: string, path: string): string {
  return new URL(path, base.endsWith("/") ? base : `${base}/`).href;
}

interface PendingToolCall {
  id: string | null;
  name: string;
  arguments: string;
}

/**
 * A cloud model through OpenAI's streaming Chat Completions API (step 6.5; live use and the model
 * choice are ROADMAP 9.4). Chat Completions, not the newer Responses API: our contract is already
 * "messages in, events out" with the history kept by us, and the same wire format is spoken by
 * Ollama (`/v1`), vLLM and Azure, so one adapter covers them. `store: false` (calls are PHI: nothing
 * kept for OpenAI's evals/distillation), usage requested in the last chunk, no stream obfuscation
 * (padding we would only throw away). Tool calls are assembled from their pieces by `index` and
 * emitted when the choice finishes. When the engine stops reading (barge-in, output guard), the
 * request is aborted, so generation (and billing) stops. Errors carry a code, never OpenAI's text.
 * No retries here: a failed turn gets the engine's fixed fallback line at once (a voice caller
 * cannot wait for a backoff).
 */
export function createOpenAiLlmProvider({ baseUrl, apiKey, model, temperature, fetch: fetchFn = fetch }: OpenAiOptions): LlmProvider {
  const chatUrl = joinUrl(baseUrl, "chat/completions");
  let generatedIds = 0;

  return {
    name: "openai",
    languages: LLM_PROVIDER_LANGUAGES.openai,
    async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
      const stop = new AbortController();
      const signal = request.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, request.signal]);
      const fail = (error: unknown): never => {
        if (request.signal?.aborted === true) throw new LlmError(abortCode(request.signal));
        if (error instanceof LlmError) throw error;
        if (isAbortError(error)) throw new LlmError("aborted");
        throw new LlmError("provider-unavailable", "UNREACHABLE");
      };
      try {
        let response: Response;
        try {
          response = await fetchFn(chatUrl, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "text/event-stream" },
            body: JSON.stringify({
              model,
              stream: true,
              stream_options: { include_usage: true, include_obfuscation: false },
              store: false,
              max_completion_tokens: request.maxOutputTokens,
              ...(temperature === null ? {} : { temperature }),
              messages: request.messages.map(toOpenAiMessage),
              ...(request.tools.length === 0
                ? {}
                : { tools: request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) }),
            }),
            signal,
          });
        } catch (error) {
          return fail(error);
        }
        if (!response.ok || response.body === null) throw await statusError(response);

        const pending = new Map<number, PendingToolCall>();
        let finishReason: LlmFinishReason | null = null;
        let usage = { inputTokens: 0, outputTokens: 0 };
        let data: string[] = [];

        const takeToolCalls = (): LlmToolCall[] => {
          const calls = [...pending.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
          pending.clear();
          return calls.map((call) => {
            if (call.name === "") throw new LlmError("bad-response", "TOOL_CALL_WITHOUT_NAME");
            generatedIds += 1;
            return { id: call.id ?? `openai_${String(generatedIds)}`, name: call.name, arguments: parseArguments(call.arguments) };
          });
        };

        // One complete event (its `data:` lines joined). Returns true at `[DONE]`.
        const handleEvent = function* (payload: string): Generator<LlmEvent, boolean> {
          if (payload === "[DONE]") return true;
          let json: unknown;
          try {
            json = JSON.parse(payload);
          } catch {
            throw new LlmError("bad-response", "NOT_JSON");
          }
          const parsed = chunkSchema.safeParse(json);
          if (!parsed.success) throw new LlmError("bad-response", "UNEXPECTED_EVENT");
          const chunk = parsed.data;
          // An error inside the stream (not documented for Chat Completions; seen from compatible servers): text not passed on.
          if (chunk.error !== undefined && chunk.error !== null) throw new LlmError("provider-unavailable", "STREAM_ERROR");
          if (chunk.usage !== undefined && chunk.usage !== null) {
            usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 };
          }
          for (const choice of chunk.choices ?? []) {
            const delta = choice.delta;
            // A refusal is the model's own "I can't help with that": said like any reply.
            const text = (delta?.content ?? "") + (delta?.refusal ?? "");
            if (text !== "") yield { type: "text", text };
            for (const piece of delta?.tool_calls ?? []) {
              const call = pending.get(piece.index) ?? { id: null, name: "", arguments: "" };
              if (piece.id !== undefined && piece.id !== null && piece.id !== "") call.id ??= piece.id;
              if (call.name === "" && piece.function?.name !== undefined && piece.function.name !== null) call.name = piece.function.name;
              call.arguments += piece.function?.arguments ?? "";
              pending.set(piece.index, call);
            }
            const reason = choice.finish_reason;
            if (reason === undefined || reason === null) continue;
            // Content removed by OpenAI's filters: nothing usable to say (the engine says its fallback line).
            if (reason === "content_filter") throw new LlmError("provider-rejected", "CONTENT_FILTER");
            const calls = takeToolCalls();
            for (const call of calls) yield { type: "tool-call", call };
            finishReason = calls.length > 0 || reason === "tool_calls" || reason === "function_call" ? "tool-calls" : reason === "length" ? "length" : "stop";
          }
          return false;
        };

        let ended = false;
        try {
          // Server-sent events: `data:` lines up to a blank line form one event; comments (":") and other fields are ignored.
          for await (const line of readLines(response.body)) {
            if (line === "") {
              if (data.length > 0) ended = yield* handleEvent(data.join("\n"));
              data = [];
            } else if (line.startsWith("data:")) {
              data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
            }
            if (ended) break;
          }
          if (!ended && data.length > 0) ended = yield* handleEvent(data.join("\n"));
        } catch (error) {
          return fail(error);
        }
        // The usage chunk may be missing when a stream is cut short, but without a finish reason the answer is incomplete.
        if (finishReason === null) throw new LlmError("bad-response", "NO_FINISH");
        yield { type: "done", finishReason, usage };
      } finally {
        // Also when the consumer stopped early: closing the request makes OpenAI stop generating.
        stop.abort();
      }
    },
  };
}

/**
 * `/health/ready` "language-model": `GET <base>/models/<model>` (free, no tokens) answers, so the
 * key works and the model exists for it. 404 = the model is unknown to this key; 401 = a wrong key.
 */
export function createOpenAiHealthCheck({ baseUrl, apiKey, model, fetch: fetchFn = fetch }: Pick<OpenAiOptions, "baseUrl" | "apiKey" | "model" | "fetch">): HealthCheck {
  // ":" may stay in a path segment (fine-tuned names, "qwen3:4b" on a compatible server); everything else is escaped.
  const modelUrl = joinUrl(baseUrl, `models/${encodeURIComponent(model).replaceAll("%3A", ":")}`);
  return {
    name: "language-model",
    async check() {
      const response = await fetchFn(modelUrl, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(2000) });
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) throw new LlmError("provider-rejected", "MODEL_MISSING");
      if (!response.ok) throw new LlmError(response.status < 500 ? "provider-rejected" : "provider-unavailable", `HTTP_${String(response.status)}`);
    },
    describeFailure(error) {
      if (error instanceof LlmError) return error.detail ?? error.code;
      if (isAbortError(error)) return "TIMEOUT";
      const code = error instanceof Error && typeof error.cause === "object" && error.cause !== null && "code" in error.cause ? error.cause.code : undefined;
      return code === "ECONNREFUSED" ? "CONNECTION_REFUSED" : "UNREACHABLE";
    },
  };
}
