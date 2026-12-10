/**
 * Speech-to-text providers selectable with STT_PROVIDER:
 *   none      = no transcription (the production default until a real provider is configured);
 *   simulated = scripted transcripts, deterministic, for tests and development (refused in production);
 *   local     = whisper.cpp's `whisper-server` on this machine (free; utterances cut by our own VAD);
 *   deepgram  = Deepgram's streaming API (paid; DEEPGRAM_API_KEY; live test in ROADMAP Phase 9.3).
 * Kept free of imports so the configuration can read it.
 */
export const STT_PROVIDERS = ["none", "simulated", "local", "deepgram"] as const;
export type SttProviderName = (typeof STT_PROVIDERS)[number];

/** Languages (BCP 47) each provider can transcribe (decision D9: English now, others per provider later). */
export const STT_PROVIDER_LANGUAGES: Readonly<Record<SttProviderName, readonly string[]>> = {
  none: [],
  simulated: ["en"],
  // The installed Whisper models are the English-only builds (base.en, small.en).
  local: ["en"],
  // Deepgram's nova-3 transcribes many languages; D9 enables English only until each one is tested.
  deepgram: ["en"],
};

export const DEEPGRAM_DEFAULT_LISTEN_URL = "wss://api.deepgram.com/v1/listen";

/** whisper.cpp's `whisper-server`, started as in docs/phase-05/step-5.6.md. */
export const LOCAL_STT_DEFAULT_URL = "http://127.0.0.1:8178/inference";

/** "en", "bn", "en-US": a primary language subtag, optionally a region. */
export const LANGUAGE_TAG_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
