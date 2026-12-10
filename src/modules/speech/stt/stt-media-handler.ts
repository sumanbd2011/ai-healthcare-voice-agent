import { logger } from "../../../utils/logger.js";
import { MULAW_SAMPLE_RATE } from "../../telephony/audio/mulaw.js";
import type { MediaStreamHandler, MediaStreamHandlerFactory } from "../../telephony/media/media-stream-session.js";
import type { SttEvent, SttProvider } from "./stt.types.js";

/** Told about every STT event of a call (5.4: store finals, broadcast interims). Must not throw. */
export type SttEventListener = (callId: string, event: SttEvent) => void;

export interface SttHandlerOptions {
  provider: SttProvider;
  language: string;
  onEvent?: SttEventListener;
  /** Called once the call's STT stream is open (6.6: the voice agent starts with it). Must not throw. */
  onStarted?: (callId: string) => void;
  /**
   * Awaited after the call's STT stream has finished (its last final passed to `onEvent`): e.g.
   * until that final is stored. The media server records the call's end after this.
   */
  onFinished?: (callId: string) => Promise<void>;
  /** Wall clock in ms (performance.now by default): for the latency figures. */
  now?: () => number;
}

/** How far back frame arrival times are kept for the latency figure (a final older than this is not measured). */
const ARRIVAL_HISTORY_MS = 60_000;

export interface SttCallStats {
  frames: number;
  utterances: number;
  interims: number;
  finals: number;
  errors: number;
  /**
   * Per final: wall-clock ms from the arrival of the audio frame where the utterance's speech ended
   * to the final transcript. It includes the provider's endpointing wait (quiet it must hear first).
   */
  finalLatenciesMs: number[];
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? null) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * The bridge from a call's Media Stream (Twilio's, or the dashboard's local voice test) to a
 * speech-to-text stream: one STT stream per call, every inbound frame forwarded, events passed on.
 * Logs only counts and timings: transcripts are PHI.
 */
export function createSttHandlerFactory({ provider, language, onEvent, onStarted, onFinished, now = () => performance.now() }: SttHandlerOptions): MediaStreamHandlerFactory {
  return (session) => {
    const callId = session.callId;
    const stats: SttCallStats = { frames: 0, utterances: 0, interims: 0, finals: 0, errors: 0, finalLatenciesMs: [] };
    /** [audio position at the end of the frame (ms), when it arrived], oldest first. */
    const arrivals: [number, number][] = [];
    let positionMs = 0;
    let failed = false;
    let listenerFailed = false;

    const arrivalOf = (audioMs: number): number | undefined => arrivals.find(([endMs]) => endMs >= audioMs)?.[1];

    const stream = provider.open({ callId, language }, (event) => {
      if (event.type === "speech-started") stats.utterances += 1;
      else if (event.type === "error") {
        stats.errors += 1;
        logger.warn("Speech-to-text error", { callId, provider: provider.name, code: event.code, retryable: event.retryable });
      } else if (event.type === "transcript") {
        if (event.isFinal) {
          stats.finals += 1;
          const arrivedAt = arrivalOf(event.endMs);
          if (arrivedAt !== undefined) stats.finalLatenciesMs.push(Math.round(now() - arrivedAt));
        } else {
          stats.interims += 1;
        }
      }
      try {
        onEvent?.(callId, event);
      } catch (error) {
        // Once per call: a broken listener would otherwise log every interim result.
        if (!listenerFailed) logger.warn("Speech-to-text listener failed", { callId, error: error instanceof Error ? error.name : "unknown" });
        listenerFailed = true;
      }
    });

    try {
      onStarted?.(callId);
    } catch (error) {
      logger.warn("Speech-to-text start listener failed", { callId, error: error instanceof Error ? error.name : "unknown" });
    }

    const handler: MediaStreamHandler = {
      onAudio(frame) {
        if (failed) return;
        positionMs += (frame.length * 1000) / MULAW_SAMPLE_RATE;
        stats.frames += 1;
        arrivals.push([positionMs, now()]);
        while (arrivals.length > 0 && (arrivals[0]?.[0] ?? 0) < positionMs - ARRIVAL_HISTORY_MS) arrivals.shift();
        try {
          stream.sendAudio(frame);
        } catch (error) {
          // A provider bug must not end the call: stop transcribing it instead.
          failed = true;
          stats.errors += 1;
          logger.error("Speech-to-text stream failed; transcription stopped for this call", {
            callId,
            provider: provider.name,
            error: error instanceof Error ? error.name : "unknown",
          });
          stream.close();
        }
      },
      async onEnd(reason) {
        const done = failed ? Promise.resolve() : stream.finish();
        await done
          .catch(() => {
            stats.errors += 1;
          })
          .finally(() => {
            stream.close();
            logger.info("Speech-to-text finished", {
              callId,
              provider: provider.name,
              reason,
              frames: stats.frames,
              utterances: stats.utterances,
              interims: stats.interims,
              finals: stats.finals,
              errors: stats.errors,
              finalLatencyMedianMs: median(stats.finalLatenciesMs),
              finalLatencyMaxMs: stats.finalLatenciesMs.length === 0 ? null : Math.max(...stats.finalLatenciesMs),
            });
          });
        await onFinished?.(callId);
      },
    };
    return handler;
  };
}
