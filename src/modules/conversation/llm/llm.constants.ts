/**
 * LLM providers selectable with LLM_PROVIDER:
 *   none      = no conversation (the production default until a real provider is configured);
 *   simulated = scripted replies and tool calls, deterministic, for tests and development (refused in production);
 *   ollama    = a local model through Ollama (6.4, decision D10: qwen3:4b-instruct), free, CPU;
 *   openai    = OpenAI's Chat Completions API (6.5; paid, live use in Phase 9.4), or any server speaking it.
 * Kept free of imports so the configuration can read it.
 */
export const LLM_PROVIDERS = ["none", "simulated", "ollama", "openai"] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];

/** Languages (BCP 47) each provider can hold a conversation in (decision D9: English now). */
export const LLM_PROVIDER_LANGUAGES: Readonly<Record<LlmProviderName, readonly string[]>> = {
  none: [],
  simulated: ["en"],
  ollama: ["en"],
  // The models speak many languages; the prompt and the tests are English (D9).
  openai: ["en"],
};
