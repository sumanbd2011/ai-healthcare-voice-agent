import { logger } from "../../../utils/logger.js";
import type { MediaStreamHandler, MediaStreamHandlerFactory } from "./media-stream-session.js";

type Hook = keyof MediaStreamHandler;

/**
 * Several consumers of one call's audio (speech-to-text, the dev echo, later the agent), each called
 * in order. A consumer that throws (when it starts or later) is logged and skipped: one broken
 * consumer never ends the call or starves the others. `onEnd` waits for every consumer's own end.
 * Returns undefined when there is nothing to combine.
 */
export function combineHandlerFactories(factories: readonly MediaStreamHandlerFactory[]): MediaStreamHandlerFactory | undefined {
  if (factories.length === 0) return undefined;
  if (factories.length === 1) return factories[0];
  return (session) => {
    const handlers: MediaStreamHandler[] = [];
    for (const factory of factories) {
      try {
        const handler = factory(session);
        if (handler !== undefined) handlers.push(handler);
      } catch (error) {
        logger.warn("Media Stream audio consumer could not start", { callId: session.callId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    if (handlers.length === 0) return undefined;
    const each = (hook: Hook, call: (handler: MediaStreamHandler) => void) => {
      for (const handler of handlers) {
        try {
          call(handler);
        } catch (error) {
          logger.warn("Media Stream audio consumer failed", { callId: session.callId, hook, error: error instanceof Error ? error.name : "unknown" });
        }
      }
    };
    return {
      onAudio: (frame, timestampMs) => {
        each("onAudio", (handler) => handler.onAudio?.(frame, timestampMs));
      },
      onMark: (name) => {
        each("onMark", (handler) => handler.onMark?.(name));
      },
      onDtmf: (digit) => {
        each("onDtmf", (handler) => handler.onDtmf?.(digit));
      },
      onEnd: async (reason) => {
        const endings: Promise<void>[] = [];
        each("onEnd", (handler) => {
          const ended = handler.onEnd?.(reason);
          if (ended !== undefined) endings.push(ended);
        });
        for (const result of await Promise.allSettled(endings)) {
          if (result.status === "rejected") {
            const error: unknown = result.reason;
            logger.warn("Media Stream audio consumer failed", { callId: session.callId, hook: "onEnd", error: error instanceof Error ? error.name : "unknown" });
          }
        }
      },
    };
  };
}
