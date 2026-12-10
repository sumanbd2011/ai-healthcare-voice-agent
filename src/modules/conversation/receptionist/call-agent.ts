import type { CallLimitsConfig } from "../../../interfaces/app-config.interface.js";
import { logger } from "../../../utils/logger.js";
import type { Conversation } from "../conversation.js";
import type { ConversationEngine, RespondOptions, TurnResult } from "../conversation-engine.js";
import type { CallSession } from "./call-session.js";
import { EMERGENCY_REPLY, soundsLikeEmergency } from "./guardrails.js";

/** Said on every turn once the call is being handed to staff: the model is not asked any more. */
export const HOLD_REPLY = "Please stay on the line, a member of staff will be with you shortly.";
/** Said when a per-call limit is reached (then the call is handed to staff). */
export const LIMIT_REPLY = "I need to pass you to a member of staff now. Please stay on the line.";

export const CALL_LIMITS = ["duration", "turns", "tokens", "cost"] as const;
export type CallLimit = (typeof CALL_LIMITS)[number];

/**
 * model = the model answered (see `turn`); emergency = the fixed 999 reply (the model was not asked);
 * limit = a per-call limit was reached; held = the call is already being handed to staff.
 */
export const AGENT_TURN_KINDS = ["model", "emergency", "limit", "held"] as const;
export type AgentTurnKind = (typeof AGENT_TURN_KINDS)[number];

export interface AgentTurn {
  kind: AgentTurnKind;
  /** Everything said this turn. */
  text: string;
  /** The model's turn (kind "model"), else null. */
  turn: TurnResult | null;
  limit: CallLimit | null;
}

export interface CallUsage {
  /** The caller's turns the model answered (the greeting is not counted). */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  /** Estimated from LLM_*_USD_PER_MILLION. */
  costUsd: number;
}

export interface CallAgentOptions {
  engine: ConversationEngine;
  session: CallSession;
  conversation: Conversation;
  limits: CallLimitsConfig;
  pricing: { inputUsdPerMillion: number; outputUsdPerMillion: number };
  /** Wall clock in ms for the call's duration limit. */
  clock?: () => number;
}

/**
 * The receptionist on ONE call: the conversation engine plus the per-call guardrails that must not
 * depend on the model following its prompt.
 *
 * Before each of the caller's turns, in this order:
 *  1. an emergency in the caller's words → the fixed 999 reply + handoff (even after a handoff);
 *  2. the call already handed to staff → a fixed "please hold" (the model is not asked again);
 *  3. a per-call limit (duration, turns, tokens, cost) reached → a fixed line + handoff;
 *  4. otherwise the model answers, its sentences checked by the engine's output guard.
 * The limits are checked BEFORE a turn: the turn that crosses one still finishes.
 */
export class CallAgent {
  private readonly engine: ConversationEngine;
  readonly session: CallSession;
  private readonly conversation: Conversation;
  private readonly limits: CallLimitsConfig;
  private readonly pricing: CallAgentOptions["pricing"];
  private readonly clock: () => number;
  private readonly startedAt: number;
  private readonly spent: CallUsage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  private readonly guardrails: string[] = [];

  constructor({ engine, session, conversation, limits, pricing, clock = () => Date.now() }: CallAgentOptions) {
    this.engine = engine;
    this.session = session;
    this.conversation = conversation;
    this.limits = limits;
    this.pricing = pricing;
    this.clock = clock;
    this.startedAt = clock();
  }

  get usage(): Readonly<CallUsage> {
    return { ...this.spent };
  }

  /** See `ConversationEngine.prefill`: loads a local model and caches the shared prompt prefix. Returns ms. */
  async warmUp(signal?: AbortSignal): Promise<number> {
    return this.engine.prefill(this.conversation, signal);
  }

  /** The agent speaks first when the call is answered. */
  async greet(options: RespondOptions = {}): Promise<AgentTurn> {
    return this.ask(null, options);
  }

  /** One final transcript of the caller → the agent's reply (pieces through `onText`). */
  async respond(callerText: string, options: RespondOptions = {}): Promise<AgentTurn> {
    if (soundsLikeEmergency(callerText)) {
      this.session.requestHandoff("emergency");
      return this.fixed("emergency", callerText, EMERGENCY_REPLY, options, null);
    }
    if (this.session.handoff !== null) return this.fixed("held", callerText, HOLD_REPLY, options, null);
    const limit = this.reachedLimit();
    if (limit !== null) {
      logger.warn("Agent call limit reached", { callId: this.session.callId, limit });
      this.session.requestHandoff("limit-reached");
      return this.fixed("limit", callerText, LIMIT_REPLY, options, limit);
    }
    const turn = await this.ask(callerText, options);
    this.spent.turns += 1;
    return turn;
  }

  /** One line per call when it ends: counts and money only, never words. */
  logSummary(): void {
    logger.info("Agent call finished", {
      callId: this.session.callId,
      turns: this.spent.turns,
      usageInput: this.spent.inputTokens,
      usageOutput: this.spent.outputTokens,
      costUsd: Math.round(this.spent.costUsd * 1e6) / 1e6,
      guardrails: this.guardrails,
      handoff: this.session.handoff?.reason ?? null,
      verified: this.session.verifiedPatientId !== null,
    });
  }

  private async ask(callerText: string | null, options: RespondOptions): Promise<AgentTurn> {
    const turn = await this.engine.respond(this.conversation, callerText, options);
    this.spent.inputTokens += turn.usage.inputTokens;
    this.spent.outputTokens += turn.usage.outputTokens;
    this.spent.costUsd += (turn.usage.inputTokens * this.pricing.inputUsdPerMillion + turn.usage.outputTokens * this.pricing.outputUsdPerMillion) / 1e6;
    if (turn.guardrail !== null) this.guardrails.push(turn.guardrail);
    return { kind: "model", text: turn.text, turn, limit: null };
  }

  private fixed(kind: Exclude<AgentTurnKind, "model">, callerText: string, reply: string, { onText }: RespondOptions, limit: CallLimit | null): AgentTurn {
    // Kept in the history like any turn: staff (and the model, if the call goes back to it) see what happened.
    this.conversation.addUser(callerText);
    this.conversation.addAssistant(reply);
    onText?.(reply);
    if (kind !== "held") this.guardrails.push(kind === "limit" ? `limit:${limit ?? "unknown"}` : kind);
    logger.info("Agent turn answered without the model", { callId: this.session.callId, kind, limit });
    return { kind, text: reply, turn: null, limit };
  }

  private reachedLimit(): CallLimit | null {
    if (this.clock() - this.startedAt >= this.limits.maxDurationMs) return "duration";
    if (this.spent.turns >= this.limits.maxTurns) return "turns";
    if (this.spent.inputTokens + this.spent.outputTokens >= this.limits.maxTokens) return "tokens";
    if (this.limits.maxCostUsd > 0 && this.spent.costUsd >= this.limits.maxCostUsd) return "cost";
    return null;
  }
}
