import type { LlmConfig } from "../../../interfaces/app-config.interface.js";
import type { LlmProvider } from "./llm.types.js";
import { createSimulatedLlmProvider } from "./simulated-llm.provider.js";

/** LLM_PROVIDER → the provider (null = no conversation). The only place that knows the implementations. */
export function createLlmProvider(llm: LlmConfig): LlmProvider | null {
  switch (llm.provider) {
    case "none":
      return null;
    case "simulated":
      return createSimulatedLlmProvider();
  }
}
