/**
 * npm run llm:chat
 *
 * Talk to the receptionist in this terminal, as a caller would (text instead of speech): the
 * provider LLM_PROVIDER selects (from .env), and the same receptionist a call will use
 * (`createCallAgent`: versioned prompt, tools, output guard, emergency reply, per-call limits). The
 * tools work on IN-MEMORY data with the sample doctors (no database is touched; no patients exist, so
 * identity checks fail). The agent greets first; type a line and press Enter; an empty
 * line, /quit or the end of the input ends. After each reply: the turn's outcome, tool calls and
 * timings (time to the first text, whole turn), the figures 6.4 compares between providers.
 * Service logs are quiet (warnings only) unless LOG_LEVEL is set.
 *
 * A developer tool: the conversation is printed to YOUR console only (never to the service logs).
 * Use fictional details only, never real patient data. Refused in production.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

// Before the config loads (dotenv never overrides a variable that is already set).
process.env["LOG_LEVEL"] ??= "warn";
const { loadConfig } = await import("../../config/index.js");
const { InMemoryAppointmentRepository } = await import("../appointments/appointment.repository.js");
const { InMemoryAvailabilityRepository } = await import("../availability/availability.repository.js");
const { InMemoryDoctorRepository } = await import("../doctors/doctor.repository.js");
const { seedDoctors } = await import("../doctors/doctor.seed.js");
const { InMemoryPatientRepository } = await import("../patients/patient.repository.js");
const { createLlmProvider } = await import("./llm/llm-provider.factory.js");
const { RECEPTIONIST_PROMPT_VERSION } = await import("./prompts/receptionist.prompt.js");
const { createCallAgent, createReceptionistToolDeps } = await import("./receptionist/receptionist.factory.js");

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

const doctorRepository = new InMemoryDoctorRepository();
await seedDoctors(doctorRepository);
const patientRepository = new InMemoryPatientRepository();
const agent = createCallAgent({
  config,
  provider,
  tools: createReceptionistToolDeps(config, {
    doctorRepository,
    patientRepository,
    availabilityRepository: new InMemoryAvailabilityRepository(doctorRepository),
    appointmentRepository: new InMemoryAppointmentRepository(doctorRepository, patientRepository),
  }),
  call: { id: randomUUID(), fromNumber: null },
});
console.log(`${provider.name} (${llm.language}), prompt ${RECEPTIONIST_PROMPT_VERSION}, clinic "${clinicName}". Empty line or /quit to end.\n`);

const turn = async (said: string | null): Promise<void> => {
  process.stdout.write("Agent: ");
  const options = { onText: (piece: string) => process.stdout.write(piece) };
  const reply = said === null ? await agent.greet(options) : await agent.respond(said, options);
  const result = reply.turn;
  if (result === null) {
    console.log(`\n  [${reply.kind}${reply.limit === null ? "" : `: ${reply.limit}`}; the model was not asked; handoff: ${agent.session.handoff?.reason ?? "none"}]\n`);
    return;
  }
  const tools = result.toolCalls.map((call) => (call.ok ? call.name : `${call.name} (${call.code ?? call.failure ?? "failed"})`));
  const why = result.errorCode ?? result.guardrail;
  console.log(
    `\n  [${result.outcome}${why === null ? "" : `: ${why}`}; first text ${String(result.firstTextMs ?? "-")} ms, turn ${String(result.totalMs)} ms; ` +
      `${String(result.rounds)} request(s), ${String(result.usage.inputTokens)} → ${String(result.usage.outputTokens)} tokens${tools.length > 0 ? `; tools: ${tools.join(", ")}` : ""}]\n`,
  );
};

const terminal = createInterface({ input: process.stdin, output: process.stdout, prompt: "You:   " });
// Piped input can end while a (slow, local) turn is still running: prompting a closed interface throws.
let inputEnded = false;
terminal.on("close", () => {
  inputEnded = true;
});
const promptAgain = () => {
  if (!inputEnded) terminal.prompt();
};
// Created BEFORE the warm-up and the greeting: lines typed or piped while a slow turn runs are queued, not lost
// (readline's iterator only starts listening when it is created).
const lines = terminal[Symbol.asyncIterator]();
process.stdout.write("Loading the model and its prompt cache … ");
console.log(`ready in ${((await agent.warmUp()) / 1000).toFixed(1)} s.\n`);
await turn(null);
promptAgain();
for (let next = await lines.next(); next.done !== true; next = await lines.next()) {
  const line = next.value.trim();
  if (line === "" || line === "/quit") break;
  if (!process.stdin.isTTY) console.log(line); // piped input: show what "you" said
  await turn(line);
  promptAgain();
}
terminal.close();
const { turns, inputTokens, outputTokens, costUsd } = agent.usage;
console.log(`\nCall: ${String(turns)} turn(s), ${String(inputTokens)} → ${String(outputTokens)} tokens, ~$${costUsd.toFixed(4)}; handoff: ${agent.session.handoff?.reason ?? "none"}.`);
