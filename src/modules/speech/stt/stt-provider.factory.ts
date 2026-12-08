import type { SttConfig } from "../../../interfaces/app-config.interface.js";
import { createSimulatedSttProvider } from "./simulated-stt.provider.js";
import type { SttProvider } from "./stt.types.js";

/** STT_PROVIDER → the provider (null = no transcription). The only place that knows the implementations. */
export function createSttProvider(stt: SttConfig): SttProvider | null {
  switch (stt.provider) {
    case "none":
      return null;
    case "simulated":
      return createSimulatedSttProvider();
  }
}
