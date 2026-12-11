import { z } from "zod";

import type { LlmToolCall, LlmToolDefinition } from "../llm/llm.types.js";

/** What a tool gets besides its arguments. */
export interface ToolContext {
  callId: string;
  /** The turn's signal (barge-in, hang-up, time limit): pass it to anything slow. */
  signal: AbortSignal;
}

/**
 * unknown-tool / invalid-arguments = the model's mistake; failed = the tool broke (nothing more is
 * said about why); refused = a business answer the model must act on (slot taken, caller not verified).
 */
export const TOOL_FAILURES = ["unknown-tool", "invalid-arguments", "failed", "refused"] as const;
export type ToolFailure = (typeof TOOL_FAILURES)[number];

/** A tool call's result, as the JSON text the model reads next. */
export type ToolOutcome =
  | { ok: true; content: string }
  | { ok: false; failure: Exclude<ToolFailure, "refused">; content: string }
  | { ok: false; failure: "refused"; code: string; content: string };

const REFUSAL_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Thrown by a tool for an expected "no": the model reads `{"error": code, "message": guidance}` and
 * the turn log records `tool:code`. Both are fixed text written by us: never put data in them.
 */
export class ToolRefusal extends Error {
  override readonly name = "ToolRefusal";
  readonly code: string;
  /** What the model should do next, e.g. "Offer other times from list_slots." */
  readonly guidance: string;

  constructor(code: string, guidance: string) {
    super(code);
    if (!REFUSAL_CODE_PATTERN.test(code)) throw new Error(`Invalid refusal code "${code}"`);
    this.code = code;
    this.guidance = guidance;
  }
}

/** A tool ready for the registry: its JSON Schema for the model and a runner that validates first. */
export interface Tool {
  readonly name: string;
  readonly definition: LlmToolDefinition;
  run(rawArguments: unknown, context: ToolContext): Promise<ToolOutcome>;
}

export interface ToolSpec<Schema extends z.ZodObject> {
  /** snake_case, as models expect (OpenAI allows at most 64 characters). */
  name: string;
  /** Read by the model: when to use the tool and what it returns. */
  description: string;
  /** Strict object schema: the model's arguments are validated with it before `execute` runs. */
  parameters: Schema;
  /**
   * Returns plain data (sent to the model as JSON). Throw a `ToolRefusal` for an expected "no";
   * anything else thrown = "tool_failed" (the error text is never sent).
   */
  execute(args: z.output<Schema>, context: ToolContext): Promise<unknown>;
}

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const failure = (kind: Exclude<ToolFailure, "refused">, body: Record<string, unknown>): ToolOutcome => ({ ok: false, failure: kind, content: JSON.stringify(body) });

/**
 * Turns a Zod-typed tool into one the model can call. The model's arguments are untrusted input
 * (like a request body): validated first; problems go back to the model as paths + messages (Zod's
 * messages name types and limits, never the received values), so it can correct itself.
 */
export function defineTool<Schema extends z.ZodObject>(spec: ToolSpec<Schema>): Tool {
  if (!TOOL_NAME_PATTERN.test(spec.name)) throw new Error(`Invalid tool name "${spec.name}" (snake_case, at most 64 characters)`);
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(spec.parameters, { io: "input" }) as Record<string, unknown>;
  return {
    name: spec.name,
    definition: { name: spec.name, description: spec.description, parameters },
    async run(rawArguments, context) {
      const parsed = spec.parameters.safeParse(rawArguments);
      if (!parsed.success) {
        return failure("invalid-arguments", {
          error: "invalid_arguments",
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        });
      }
      try {
        return { ok: true, content: JSON.stringify((await spec.execute(parsed.data, context)) ?? null) };
      } catch (error) {
        // A refusal is an answer, even if the turn was cancelled meanwhile.
        if (error instanceof ToolRefusal) {
          return { ok: false, failure: "refused", code: error.code, content: JSON.stringify({ error: error.code, message: error.guidance }) };
        }
        // The turn was cancelled: not the tool's failure, the engine handles it.
        if (context.signal.aborted) throw error;
        return failure("failed", { error: "tool_failed" });
      }
    },
  };
}

/** The tools of a conversation, by name. */
export class ToolRegistry {
  private readonly tools: ReadonlyMap<string, Tool>;

  constructor(tools: readonly Tool[] = []) {
    const byName = new Map<string, Tool>();
    for (const tool of tools) {
      if (byName.has(tool.name)) throw new Error(`Duplicate tool name "${tool.name}"`);
      byName.set(tool.name, tool);
    }
    this.tools = byName;
  }

  /** What the model is told it may call (in registration order: stable, so provider prompt caches keep working). */
  get definitions(): LlmToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  run(call: LlmToolCall, context: ToolContext): Promise<ToolOutcome> {
    const tool = this.tools.get(call.name);
    if (tool === undefined) return Promise.resolve(failure("unknown-tool", { error: "unknown_tool" }));
    return tool.run(call.arguments, context);
  }
}
