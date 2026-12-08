import { logger } from "../../../utils/logger.js";
import type { MediaStreamHandler, MediaStreamHandlerFactory } from "./media-stream-session.js";

type Hook = keyof MediaStreamHandler;

/**
 * Several consumers of one call's audio (speech-to-text, the dev echo, later the agent), each called
 * in order. A consumer that throws is logged and skipped: one broken consumer never ends the call
 * or starves the others. Returns undefined when there is nothing to combine.
 */
export function combineHandlerFactories(factories: readonly MediaStreamHandlerFactory[]): MediaStreamHandlerFactory | undefined {
  if (factories.length === 0) return undefined;
  if (factories.length === 1) return factories[0];
  return (session) => {
    const handlers = factories.map((factory) => factory(session)).filter((handler) => handler !== undefined);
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
      onEnd: (reason) => {
        each("onEnd", (handler) => handler.onEnd?.(reason));
      },
    };
  };
}
