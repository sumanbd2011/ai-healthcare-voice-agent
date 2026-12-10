/**
 * LLM providers selectable with LLM_PROVIDER:
 *   none      = no conversation (the production default until a real provider is configured);
 *   simulated = scripted replies and tool calls, deterministic, for tests and development (refused in production).
 * The local Ollama adapter (6.4) and the OpenAI adapter (6.5) are added here when they are built.
 * Kept free of imports so the configuration can read it.
 */
export const LLM_PROVIDERS = ["none", "simulated"] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];

/** Languages (BCP 47) each provider can hold a conversation in (decision D9: English now). */
export const LLM_PROVIDER_LANGUAGES: Readonly<Record<LlmProviderName, readonly string[]>> = {
  none: [],
  simulated: ["en"],
};
