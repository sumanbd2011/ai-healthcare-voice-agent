import type { LlmConfig } from "../../../interfaces/app-config.interface.js";
import type { LlmProvider } from "./llm.types.js";
import { createOllamaLlmProvider } from "./ollama/ollama-llm.provider.js";
import { createOpenAiLlmProvider } from "./openai/openai-llm.provider.js";
import { createSimulatedLlmProvider } from "./simulated-llm.provider.js";

/** LLM_PROVIDER → the provider (null = no conversation). The only place that knows the implementations. */
export function createLlmProvider(llm: LlmConfig): LlmProvider | null {
  switch (llm.provider) {
    case "none":
      return null;
    case "simulated":
      return createSimulatedLlmProvider();
    case "ollama":
      if (llm.ollama === null) throw new Error("LLM_PROVIDER=ollama without its settings");
      return createOllamaLlmProvider(llm.ollama);
    case "openai":
      if (llm.openai === null) throw new Error("LLM_PROVIDER=openai without its settings");
      return createOpenAiLlmProvider(llm.openai);
  }
}
