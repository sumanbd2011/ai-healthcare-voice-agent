import type { AppConfig } from "../../../interfaces/app-config.interface.js";
import { logger } from "../../../utils/logger.js";
import type { SttEvent } from "../../speech/stt/stt.types.js";
import type { CallEntity, CallRepository } from "../../telephony/call.repository.js";
import { AGENT_TURN_MAX_TOOLS, type AgentTurnRecord } from "../../telephony/transcripts/agent-turn.js";
import { redactCardsAcross, redactTranscript } from "../../telephony/transcripts/transcript-redaction.js";
import type { TranscriptService } from "../../telephony/transcripts/transcript.service.js";
import { LlmError, type LlmProvider } from "../llm/llm.types.js";
import type { AgentTurn, CallAgent } from "./call-agent.js";
import { soundsLikeEmergency } from "./guardrails.js";
import type { HandoffReason } from "./call-session.js";
import { createCallAgent } from "./receptionist.factory.js";
import type { ReceptionistToolDeps } from "./receptionist-tools.js";

export interface CallAgentsOptions {
  config: Pick<AppConfig, "clinic" | "agent">;
  provider: LlmProvider;
  tools: ReceptionistToolDeps;
  calls: Pick<CallRepository, "findById" | "recordHandoff">;
  transcripts: Pick<TranscriptService, "recordAgentReply">;
  /** Told when a call changes (the handoff): `deps.callEvents` broadcasts it on `calls.live`. */
  onCallChanged: (call: CallEntity) => void;
  now?: () => Date;
}

interface LiveAgent {
  /** Created and greeted; null = the call is unknown or the agent could not start. */
  ready: Promise<CallAgent | null>;
  /** The turns of this call, one at a time, in order. */
  chain: Promise<void>;
  /** Caller finals not answered yet (several arrive while a slow turn runs: answered together). */
  pending: { text: string; atMs: number }[];
  /** Aborted when the call ends: a turn in progress stops, nothing more is answered. */
  stop: AbortController;
  /** The turn in progress (aborted by an emergency the caller says meanwhile), or null. */
  turn: AbortController | null;
  /** Handoff writes still running (awaited by `finish`, so shutdown does not close the pool under them). */
  handoffWrites: Set<Promise<void>>;
  /** The handoff that happened during the current turn (recorded with its reply). */
  turnHandoff: HandoffReason | null;
  /** When the agent started on this call (≈ the start of the call's audio), ms since epoch. */
  startedAt: number;
}

/**
 * The receptionist on live calls, in TEXT mode (step 6.6): it hears the caller's final transcripts
 * and answers them, but cannot speak yet (text-to-speech and barge-in come with Phase 7). Each reply
 * is stored as an AGENT transcript segment with how it came about (tools, outcome, guardrail; no
 * PHI), so staff can follow the conversation live; a handoff is recorded on the call and broadcast
 * on `calls.live` so they are alerted.
 *
 * Lifecycle (driven by the call's speech-to-text handler): `start` when the stream starts (the
 * greeting), `hear` for each caller final, `finish` after the stream's last final (aborts a turn
 * in progress: the caller has gone). Every failure is logged with a reason and never ends the call.
 */
export class CallAgents {
  private readonly options: CallAgentsOptions;
  private readonly now: () => Date;
  private readonly live = new Map<string, LiveAgent>();

  constructor(options: CallAgentsOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
  }

  /** How many calls have an agent right now. */
  get size(): number {
    return this.live.size;
  }

  start(callId: string): void {
    if (this.live.has(callId)) return;
    const state: LiveAgent = {
      ready: Promise.resolve(null),
      chain: Promise.resolve(),
      pending: [],
      stop: new AbortController(),
      turn: null,
      handoffWrites: new Set(),
      turnHandoff: null,
      startedAt: this.now().getTime(),
    };
    this.live.set(callId, state);
    state.ready = this.create(callId, state).catch((error: unknown) => {
      logger.error("Voice agent could not start", { callId, error: error instanceof Error ? error.name : "unknown" });
      return null;
    });
    state.chain = state.ready.then(() => undefined);
  }

  /**
   * The speech-to-text listener: the caller's FINAL words are answered (in order). An emergency said
   * while a slow turn runs stops that turn, so the fixed emergency reply comes at once. Never throws.
   */
  hear(callId: string, event: SttEvent): void {
    const state = this.live.get(callId);
    if (state === undefined || state.stop.signal.aborted) return;
    if (event.type !== "transcript" || !event.isFinal || event.text.trim() === "") return;
    state.pending.push({ text: event.text.trim(), atMs: event.endMs });
    if (soundsLikeEmergency(event.text)) state.turn?.abort();
    state.chain = state.chain.then(() => this.answerPending(callId, state));
  }

  /**
   * Loads the model and its shared prompt prefix once at start-up (step 6.6), so the first caller is
   * not greeted after a cold load (Ollama on this CPU: 99 s cold vs 2.5 s warm, step 6.4). A
   * placeholder agent: nothing is stored, no tool runs. Returns the ms it took, or null (logged).
   */
  async warmUp(signal?: AbortSignal): Promise<number | null> {
    const agent = createCallAgent({
      config: this.options.config,
      provider: this.options.provider,
      tools: this.options.tools,
      call: { id: "warm-up", fromNumber: "" },
      now: this.now,
    });
    try {
      const ms = await agent.warmUp(signal);
      logger.info("Voice agent warmed up", { provider: this.options.provider.name, ms });
      return ms;
    } catch (error) {
      logger.warn("Voice agent warm-up failed", { provider: this.options.provider.name, code: error instanceof LlmError ? error.code : "unknown" });
      return null;
    }
  }

  /** Resolves when the call's agent has answered everything it heard so far (nothing is aborted). */
  async whenIdle(callId: string): Promise<void> {
    const state = this.live.get(callId);
    if (state === undefined) return;
    let chain: Promise<void>;
    do {
      chain = state.chain;
      await chain;
    } while (chain !== state.chain);
  }

  /** The call's audio has ended: stop the turn in progress, answer nothing more, log the call summary. */
  async finish(callId: string): Promise<void> {
    const state = this.live.get(callId);
    if (state === undefined) return;
    state.stop.abort();
    state.pending.length = 0;
    await state.chain;
    await Promise.all(state.handoffWrites);
    (await state.ready)?.logSummary();
    this.live.delete(callId);
  }

  /** Shutdown: every call's agent. */
  async finishAll(): Promise<void> {
    await Promise.all([...this.live.keys()].map((callId) => this.finish(callId)));
  }

  private async create(callId: string, state: LiveAgent): Promise<CallAgent | null> {
    const call = await this.options.calls.findById(callId);
    if (call === undefined) return null;
    const agent = createCallAgent({
      config: this.options.config,
      provider: this.options.provider,
      tools: this.options.tools,
      call: { id: call.id, fromNumber: call.fromNumber },
      onHandoff: (handoff) => {
        state.turnHandoff = handoff.reason;
        const write = this.recordHandoff(call.id, handoff.reason, handoff.at);
        state.handoffWrites.add(write);
        void write.finally(() => state.handoffWrites.delete(write));
      },
      now: this.now,
    });
    await this.reply(callId, state, agent, null, 0);
    return agent;
  }

  private async answerPending(callId: string, state: LiveAgent): Promise<void> {
    if (state.pending.length === 0 || state.stop.signal.aborted) return;
    const agent = await state.ready;
    if (agent === null) return;
    const finals = state.pending.splice(0);
    await this.reply(callId, state, agent, forModel(finals.map((final) => final.text)), finals.at(-1)?.atMs ?? 0);
  }

  /**
   * One turn, stored at the point of the call where its words were READY: a slow model's greeting
   * comes after what the caller said meanwhile (time since the agent started on the call), and a
   * reply never before the words it answers (`answeredMs`, audio time).
   */
  private async reply(callId: string, state: LiveAgent, agent: CallAgent, said: string | null, answeredMs: number): Promise<void> {
    state.turnHandoff = null;
    const turnControl = new AbortController();
    state.turn = turnControl;
    try {
      const options = { signal: AbortSignal.any([state.stop.signal, turnControl.signal]) };
      const turn = said === null ? await agent.greet(options) : await agent.respond(said, options);
      const atMs = Math.max(answeredMs, this.now().getTime() - state.startedAt);
      this.options.transcripts.recordAgentReply(callId, { text: turn.text, atMs, turn: toAgentTurnRecord(turn, said === null, state.turnHandoff) });
    } catch (error) {
      logger.error("Voice agent turn failed", { callId, error: error instanceof Error ? error.name : "unknown" });
    } finally {
      state.turn = null;
    }
  }

  /** Never rejects (failures are logged). */
  private recordHandoff(callId: string, reason: HandoffReason, at: Date): Promise<void> {
    logger.warn("Call handed to staff", { callId, reason });
    return this.options.calls
      .recordHandoff(callId, { reason, at: at.toISOString() })
      .then((call) => {
        if (call !== undefined) this.options.onCallChanged(call);
      })
      .catch((error: unknown) => {
        logger.error("Call handoff not recorded", { callId, error: error instanceof Error ? error.name : "unknown" });
      });
  }
}

/**
 * What the model hears of the caller's finals: card and ID numbers redacted like the stored
 * transcript ("standard": the date of birth and phone digits stay, identity checks need them), card
 * groups joined across these finals. A model provider never receives a card number it does not need
 * (the agent cannot take payments). Known gap: groups split over SEPARATE turns reach it piecewise.
 */
export function forModel(finals: readonly string[]): string {
  const redacted = finals.map((text) => redactTranscript(text, "standard").text);
  return redactCardsAcross(redacted)
    .map((final) => final.text)
    .join(" ");
}

/** What is kept about a reply: names, codes and timings, never words, arguments or results. */
export function toAgentTurnRecord(turn: AgentTurn, greeting: boolean, handoff: HandoffReason | null): AgentTurnRecord {
  return {
    kind: turn.kind,
    greeting,
    outcome: turn.turn?.outcome ?? null,
    guardrail: turn.turn?.guardrail ?? null,
    tools: (turn.turn?.toolCalls ?? []).slice(0, AGENT_TURN_MAX_TOOLS).map((call) => ({ name: call.name, ok: call.ok, code: call.code ?? call.failure })),
    firstTextMs: turn.turn?.firstTextMs ?? null,
    totalMs: turn.turn?.totalMs ?? 0,
    handoff,
  };
}
