/**
 * npm run llm:chat
 *
 * Talk to the receptionist in this terminal, as a caller would (text instead of speech): the
 * provider LLM_PROVIDER selects (from .env), the versioned receptionist prompt, the same
 * ConversationEngine a call will use. The agent greets first; type a line and press Enter; an empty
 * line, /quit or the end of the input ends. After each reply: the turn's outcome, tool calls and
 * timings (time to the first text, whole turn), the figures 6.4 compares between providers.
 * Service logs are quiet (warnings only) unless LOG_LEVEL is set.
 *
 * A developer tool: the conversation is printed to YOUR console only (never to the service logs).
 * Use fictional details only, never real patient data. Refused in production.
 */
import { createInterface } from "node:readline";

// Before the config loads (dotenv never overrides a variable that is already set).
process.env["LOG_LEVEL"] ??= "warn";
const { loadConfig } = await import("../../config/index.js");
const { Conversation } = await import("./conversation.js");
const { ConversationEngine } = await import("./conversation-engine.js");
const { createLlmProvider } = await import("./llm/llm-provider.factory.js");
const { renderReceptionistPrompt } = await import("./prompts/receptionist.prompt.js");

const config = loadConfig();
if (config.isProduction) {
  console.error("llm:chat is a development tool (NODE_ENV=production refused).");
  process.exit(1);
}
const { llm, clinicName } = config.agent;
const provider = createLlmProvider(llm);
if (provider === null) {
  console.error("LLM_PROVIDER=none: nobody to talk to. Set LLM_PROVIDER in .env.");
  process.exit(1);
}

const prompt = renderReceptionistPrompt({ clinicName, timeZone: config.clinic.timeZone, language: llm.language, now: new Date() });
const conversation = new Conversation({ callId: "llm-chat", prompt });
const engine = new ConversationEngine({
  provider,
  language: llm.language,
  maxOutputTokens: llm.maxOutputTokens,
  maxToolRounds: llm.maxToolRounds,
  turnTimeoutMs: llm.turnTimeoutMs,
});
console.log(`${provider.name} (${llm.language}), prompt ${prompt.version}, clinic "${clinicName}". Empty line or /quit to end.\n`);

const turn = async (said: string | null): Promise<void> => {
  process.stdout.write("Agent: ");
  const result = await engine.respond(conversation, said, { onText: (piece) => process.stdout.write(piece) });
  const tools = result.toolCalls.map((call) => (call.ok ? call.name : `${call.name} (${call.failure ?? "failed"})`));
  console.log(
    `\n  [${result.outcome}${result.errorCode === null ? "" : `: ${result.errorCode}`}; first text ${String(result.firstTextMs ?? "-")} ms, turn ${String(result.totalMs)} ms; ` +
      `${String(result.rounds)} request(s), ${String(result.usage.inputTokens)} → ${String(result.usage.outputTokens)} tokens${tools.length > 0 ? `; tools: ${tools.join(", ")}` : ""}]\n`,
  );
};

const terminal = createInterface({ input: process.stdin, output: process.stdout, prompt: "You:   " });
await turn(null);
terminal.prompt();
for await (const raw of terminal) {
  const line = raw.trim();
  if (line === "" || line === "/quit") break;
  if (!process.stdin.isTTY) console.log(line); // piped input: show what "you" said
  await turn(line);
  terminal.prompt();
}
terminal.close();
