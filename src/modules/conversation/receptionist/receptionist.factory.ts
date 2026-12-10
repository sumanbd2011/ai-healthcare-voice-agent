import type { AppDependencies } from "../../../dependencies.js";
import type { AgentConfig, AppConfig, ClinicConfig } from "../../../interfaces/app-config.interface.js";
import { AppointmentService } from "../../appointments/appointment.service.js";
import { DoctorService } from "../../doctors/doctor.service.js";
import { Conversation } from "../conversation.js";
import { ConversationEngine } from "../conversation-engine.js";
import type { LlmProvider } from "../llm/llm.types.js";
import { renderReceptionistPrompt } from "../prompts/receptionist.prompt.js";
import { CallAgent } from "./call-agent.js";
import { CallSession, type Handoff } from "./call-session.js";
import { receptionistOutputGuard } from "./guardrails.js";
import { createReceptionistTools, type ReceptionistToolDeps } from "./receptionist-tools.js";

type ToolRepositories = Pick<AppDependencies, "doctorRepository" | "availabilityRepository" | "appointmentRepository" | "patientRepository">;

/** The receptionist tools' services, built over the app's repositories (the same rules as the REST API). */
export function createReceptionistToolDeps(
  config: { clinic: Pick<ClinicConfig, "timeZone">; agent: Pick<AgentConfig, "clinicName"> },
  deps: ToolRepositories,
  now: () => Date = () => new Date(),
): ReceptionistToolDeps {
  return {
    doctors: new DoctorService(deps.doctorRepository, now),
    appointments: new AppointmentService({
      appointments: deps.appointmentRepository,
      availability: deps.availabilityRepository,
      doctors: deps.doctorRepository,
      patients: deps.patientRepository,
      timeZone: config.clinic.timeZone,
      now,
    }),
    patients: deps.patientRepository,
    clinicName: config.agent.clinicName,
    timeZone: config.clinic.timeZone,
    now,
  };
}

export interface CreateCallAgentOptions {
  config: { clinic: Pick<ClinicConfig, "timeZone">; agent: Pick<AgentConfig, "clinicName" | "llm" | "limits"> };
  provider: LlmProvider;
  tools: ReceptionistToolDeps;
  call: { id: string; fromNumber: string | null };
  onHandoff?: (handoff: Handoff) => void;
  now?: () => Date;
}

/** Everything the receptionist needs for one call: session, tools, prompt, guarded engine, limits. */
export function createCallAgent({ config, provider, tools, call, onHandoff, now = () => new Date() }: CreateCallAgentOptions): CallAgent {
  const session = new CallSession({ callId: call.id, callerPhone: call.fromNumber, now, ...(onHandoff === undefined ? {} : { onHandoff }) });
  const { llm, limits } = config.agent;
  const engine = new ConversationEngine({
    provider,
    tools: createReceptionistTools(tools, session),
    language: llm.language,
    maxOutputTokens: llm.maxOutputTokens,
    maxToolRounds: llm.maxToolRounds,
    turnTimeoutMs: llm.turnTimeoutMs,
    outputGuard: receptionistOutputGuard,
  });
  const prompt = renderReceptionistPrompt({ clinicName: config.agent.clinicName, timeZone: config.clinic.timeZone, language: llm.language, now: now() });
  return new CallAgent({
    engine,
    session,
    conversation: new Conversation({ callId: session.callId, prompt }),
    limits,
    pricing: { inputUsdPerMillion: llm.inputUsdPerMillion, outputUsdPerMillion: llm.outputUsdPerMillion },
    clock: () => now().getTime(),
  });
}
