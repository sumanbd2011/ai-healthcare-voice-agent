import { z } from "zod";

import type { HealthCheck } from "../../../../interfaces/system.interface.js";
import { isAbortError, isTimeoutError } from "../../../../utils/async.js";
import { LLM_PROVIDER_LANGUAGES } from "../llm.constants.js";
import { LlmError, type LlmErrorCode, type LlmEvent, type LlmFinishReason, type LlmMessage, type LlmProvider, type LlmRequest } from "../llm.types.js";

export type FetchFunction = typeof fetch;

export interface OllamaOptions {
  /** OLLAMA_URL, e.g. http://127.0.0.1:11434 (the API lives under /api). */
  url: string;
  /** OLLAMA_MODEL, e.g. qwen3:4b-instruct. */
  model: string;
  /** OLLAMA_KEEP_ALIVE: how long Ollama keeps the model loaded after a request ("30m"; loading takes seconds). */
  keepAlive: string;
  fetch?: FetchFunction;
}

/**
 * One line of Ollama's streamed `/api/chat` answer (NDJSON), read loosely: only what we use, extra
 * fields ignored. Shapes recorded from Ollama 0.40.21 (fixtures/ollama): text arrives a token per
 * line in `message.content`; tool calls arrive whole (arguments already an object), usually in the
 * last line; the last line has `done: true`, `done_reason` and the token counts.
 */
const chunkSchema = z.looseObject({
  message: z
    .looseObject({
      content: z.string().optional(),
      tool_calls: z
        .array(z.looseObject({ id: z.string().optional(), function: z.looseObject({ name: z.string(), arguments: z.unknown() }) }))
        .optional(),
    })
    .optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  error: z.string().optional(),
});


/** Our messages → Ollama's chat messages (tool results name the tool and the call they answer). */
function toOllamaMessage(message: LlmMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls.length === 0
          ? {}
          : { tool_calls: message.toolCalls.map((call) => ({ id: call.id, function: { name: call.name, arguments: call.arguments } })) }),
      };
    case "tool":
      return { role: "tool", tool_name: message.name, tool_call_id: message.toolCallId, content: message.content };
  }
}

function abortCode(signal: AbortSignal): LlmErrorCode {
  return isTimeoutError(signal.reason) ? "timeout" : "aborted";
}

/** 4xx = our request or the model name is wrong (retrying will not help); anything else = unavailable. */
function statusError(status: number): LlmError {
  return new LlmError(status >= 400 && status < 500 ? "provider-rejected" : "provider-unavailable", `HTTP_${String(status)}`);
}

/**
 * The local model through Ollama's streaming chat API (step 6.4, decision D10: qwen3:4b-instruct).
 * Temperature 0 (the same question gets the same answer: tool use is more reliable and golden tests
 * are stable), `think: false` (a receptionist must answer, not reason aloud), `num_predict` =
 * maxOutputTokens. When the engine stops reading (barge-in, output guard), the request is aborted so
 * Ollama stops generating. Errors carry a code and the HTTP status only, never Ollama's text.
 */
export function createOllamaLlmProvider({ url, model, keepAlive, fetch: fetchFn = fetch }: OllamaOptions): LlmProvider {
  const chatUrl = new URL("api/chat", url.endsWith("/") ? url : `${url}/`).href;
  let generatedIds = 0;

  return {
    name: "ollama",
    languages: LLM_PROVIDER_LANGUAGES.ollama,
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
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model,
              stream: true,
              think: false,
              keep_alive: keepAlive,
              options: { temperature: 0, num_predict: request.maxOutputTokens },
              messages: request.messages.map(toOllamaMessage),
              ...(request.tools.length === 0
                ? {}
                : { tools: request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) }),
            }),
            signal,
          });
        } catch (error) {
          return fail(error);
        }
        if (!response.ok || response.body === null) {
          await response.body?.cancel().catch(() => undefined);
          throw statusError(response.status);
        }

        const decoder = new TextDecoder();
        let buffered = "";
        let sawToolCall = false;
        let finished = false;
        const handleLine = function* (line: string): Generator<LlmEvent> {
          if (line.trim() === "") return;
          let json: unknown;
          try {
            json = JSON.parse(line);
          } catch {
            throw new LlmError("bad-response", "NOT_JSON");
          }
          const parsed = chunkSchema.safeParse(json);
          if (!parsed.success) throw new LlmError("bad-response", "UNEXPECTED_LINE");
          const chunk = parsed.data;
          // An error in the middle of a stream (e.g. the model crashed): Ollama's text is not passed on.
          if (chunk.error !== undefined) throw new LlmError("provider-unavailable", "STREAM_ERROR");
          const content = chunk.message?.content ?? "";
          if (content !== "") yield { type: "text", text: content };
          for (const call of chunk.message?.tool_calls ?? []) {
            sawToolCall = true;
            generatedIds += 1;
            yield { type: "tool-call", call: { id: call.id ?? `ollama_${String(generatedIds)}`, name: call.function.name, arguments: call.function.arguments } };
          }
          if (chunk.done === true) {
            finished = true;
            const finishReason: LlmFinishReason = sawToolCall ? "tool-calls" : chunk.done_reason === "length" ? "length" : "stop";
            yield { type: "done", finishReason, usage: { inputTokens: chunk.prompt_eval_count ?? 0, outputTokens: chunk.eval_count ?? 0 } };
          }
        };

        try {
          for await (const bytes of response.body) {
            buffered += decoder.decode(bytes, { stream: true });
            let newline = buffered.indexOf("\n");
            while (newline >= 0) {
              const line = buffered.slice(0, newline);
              buffered = buffered.slice(newline + 1);
              yield* handleLine(line);
              if (finished) return;
              newline = buffered.indexOf("\n");
            }
          }
          buffered += decoder.decode();
          yield* handleLine(buffered);
        } catch (error) {
          return fail(error);
        }
        if (!finished) throw new LlmError("bad-response", "NO_DONE");
      } finally {
        // Also when the consumer stopped early: closing the request makes Ollama stop generating.
        stop.abort();
      }
    },
  };
}

/** `/health/ready` "language-model": Ollama answers `GET /api/tags`, and the configured model is installed. */
export function createOllamaHealthCheck({ url, model, fetch: fetchFn = fetch }: Pick<OllamaOptions, "url" | "model" | "fetch">): HealthCheck {
  const tagsUrl = new URL("api/tags", url.endsWith("/") ? url : `${url}/`).href;
  const tagsSchema = z.looseObject({ models: z.array(z.looseObject({ name: z.string() })) });
  return {
    name: "language-model",
    async check() {
      const response = await fetchFn(tagsUrl, { signal: AbortSignal.timeout(2000) });
      if (!response.ok) {
        await response.body?.cancel();
        throw new LlmError("provider-unavailable", `HTTP_${String(response.status)}`);
      }
      const parsed = tagsSchema.safeParse(await response.json());
      if (!parsed.success) throw new LlmError("bad-response", "BAD_RESPONSE");
      // "qwen3:4b-instruct" is listed as such; a model pulled without a tag is listed as "<name>:latest".
      const wanted = model.includes(":") ? model : `${model}:latest`;
      if (!parsed.data.models.some((entry) => entry.name === wanted)) throw new LlmError("provider-rejected", "MODEL_MISSING");
    },
    describeFailure(error) {
      if (error instanceof LlmError) return error.detail ?? error.code;
      if (isAbortError(error)) return "TIMEOUT";
      const code = error instanceof Error && typeof error.cause === "object" && error.cause !== null && "code" in error.cause ? error.cause.code : undefined;
      return code === "ECONNREFUSED" ? "CONNECTION_REFUSED" : "UNREACHABLE";
    },
  };
}
