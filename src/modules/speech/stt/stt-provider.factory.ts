import type { SpeechConfig } from "../../../interfaces/app-config.interface.js";
import { createDeepgramSttProvider } from "./deepgram/deepgram-stt.provider.js";
import { createLocalSttProvider } from "./local/local-stt.provider.js";
import { createSimulatedSttProvider } from "./simulated-stt.provider.js";
import type { SttProvider } from "./stt.types.js";

/** STT_PROVIDER → the provider (null = no transcription). The only place that knows the implementations. */
export function createSttProvider(speech: SpeechConfig): SttProvider | null {
  switch (speech.stt.provider) {
    case "none":
      return null;
    case "simulated":
      return createSimulatedSttProvider();
    case "local":
      if (speech.local === null) throw new Error("STT_PROVIDER=local needs the local speech-to-text configuration");
      return createLocalSttProvider(speech.local);
    case "deepgram":
      // loadConfig always fills it in for this provider; checked again so a hand-built config fails loudly.
      if (speech.deepgram === null) throw new Error("STT_PROVIDER=deepgram needs the Deepgram configuration");
      return createDeepgramSttProvider(speech.deepgram);
  }
}
