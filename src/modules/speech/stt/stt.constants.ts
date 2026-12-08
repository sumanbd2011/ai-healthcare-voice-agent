/**
 * Speech-to-text providers selectable with STT_PROVIDER (more arrive in 5.3 and 5.7):
 *   none      = no transcription (the production default until a real provider is configured);
 *   simulated = scripted transcripts, deterministic, for tests and development (refused in production).
 * Kept free of imports so the configuration can read it.
 */
export const STT_PROVIDERS = ["none", "simulated"] as const;
export type SttProviderName = (typeof STT_PROVIDERS)[number];

/** Languages (BCP 47) each provider can transcribe (decision D9: English now, others per provider later). */
export const STT_PROVIDER_LANGUAGES: Readonly<Record<SttProviderName, readonly string[]>> = {
  none: [],
  simulated: ["en"],
};

/** "en", "bn", "en-US": a primary language subtag, optionally a region. */
export const LANGUAGE_TAG_PATTERN = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
