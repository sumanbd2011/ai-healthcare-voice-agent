import type { Kysely } from "kysely";

import { createDatabase, createDatabaseHealthCheck } from "./infrastructure/database/database.js";
import type { Database } from "./infrastructure/database/database.types.js";
import type { AppConfig } from "./interfaces/app-config.interface.js";
import type { AuthProvider } from "./interfaces/auth.interface.js";
import type { IdempotencyStore } from "./interfaces/idempotency.interface.js";
import type { HealthCheck } from "./interfaces/system.interface.js";
import { InMemoryRateLimitStore, type RateLimitStore } from "./middleware/rate-limit.middleware.js";
import { InMemoryAppointmentRepository, type AppointmentRepository } from "./modules/appointments/appointment.repository.js";
import { SqlServerAppointmentRepository } from "./modules/appointments/appointment.sqlserver.repository.js";
import { InMemoryAvailabilityRepository, type AvailabilityRepository } from "./modules/availability/availability.repository.js";
import { SqlServerAvailabilityRepository } from "./modules/availability/availability.sqlserver.repository.js";
import { PresenceTracker } from "./modules/chat/chat-presence.js";
import {
  InMemoryChatMessageRepository,
  InMemoryChatRoomRepository,
  type ChatMessageRepository,
  type ChatRoomRepository,
} from "./modules/chat/chat.repository.js";
import { SqlServerChatMessageRepository, SqlServerChatRoomRepository } from "./modules/chat/chat.sqlserver.repository.js";
import { InMemoryDoctorRepository, type DoctorRepository } from "./modules/doctors/doctor.repository.js";
import { SqlServerDoctorRepository } from "./modules/doctors/doctor.sqlserver.repository.js";
import {
  InMemoryPatientRepository,
  InMemoryPhiAccessLogRepository,
  type PatientRepository,
  type PhiAccessLogRepository,
} from "./modules/patients/patient.repository.js";
import { SqlServerPatientRepository, SqlServerPhiAccessLogRepository } from "./modules/patients/patient.sqlserver.repository.js";
import { ConnectionManager } from "./modules/realtime/connection-manager.js";
import { SqlServerRealtimeTicketStore } from "./modules/realtime/realtime-ticket.sqlserver.store.js";
import { InMemoryRealtimeTicketStore, type RealtimeTicketStore } from "./modules/realtime/realtime-ticket.store.js";
import { createLocalSttHealthCheck } from "./modules/speech/stt/local/whisper-client.js";
import { createOllamaHealthCheck } from "./modules/conversation/llm/ollama/ollama-llm.provider.js";
import { createOpenAiHealthCheck } from "./modules/conversation/llm/openai/openai-llm.provider.js";
import { createSttProvider } from "./modules/speech/stt/stt-provider.factory.js";
import { createLlmProvider } from "./modules/conversation/llm/llm-provider.factory.js";
import type { LlmProvider } from "./modules/conversation/llm/llm.types.js";
import { transcriptChannel } from "./modules/realtime/channel-authorization.js";
import { InMemoryTranscriptRepository, type TranscriptRepository } from "./modules/telephony/transcripts/transcript.repository.js";
import { SqlServerTranscriptRepository } from "./modules/telephony/transcripts/transcript.sqlserver.repository.js";
import { TranscriptService } from "./modules/telephony/transcripts/transcript.service.js";
import type { SttProvider } from "./modules/speech/stt/stt.types.js";
import { createCallEventBroadcaster } from "./modules/telephony/call-events.js";
import { InMemoryCallRepository, type CallRepository } from "./modules/telephony/call.repository.js";
import type { CallChangeListener } from "./modules/telephony/call.service.js";
import { SqlServerCallRepository } from "./modules/telephony/call.sqlserver.repository.js";
import { createDefaultWebhookHandlers, type WebhookHandlerRegistry } from "./modules/webhooks/webhook-handlers.js";
import { createWebhookProviders, type WebhookProviderRegistry } from "./modules/webhooks/webhook-providers.js";
import { createAuthProvider } from "./services/auth/auth-providers.js";
import { InMemoryIdempotencyStore } from "./services/idempotency.service.js";
import { SqlServerIdempotencyStore } from "./services/idempotency.sqlserver.store.js";

/**
 * Everything with state or an external boundary, created in one place (composition root).
 * When SQL Server or Redis arrive, only this file changes: swap the in-memory
 * implementations for real ones behind the same interfaces. Tests pass overrides.
 */
export interface AppDependencies {
  readonly doctorRepository: DoctorRepository;
  /** Doctor weekly hours, slot length and time-off. */
  readonly availabilityRepository: AvailabilityRepository;
  /** Appointments (no double booking: per-doctor lock + filtered unique index). */
  readonly appointmentRepository: AppointmentRepository;
  /** Patient records (PHI). */
  readonly patientRepository: PatientRepository;
  /** Append-only audit of PHI reveals. */
  readonly phiAccessLog: PhiAccessLogRepository;
  readonly authProvider: AuthProvider;
  /** Stays in memory with every provider (per instance); Redis is the multi-instance plan. */
  readonly rateLimitStore: RateLimitStore;
  /** Phone calls (Twilio CallSid; From/To are PHI). */
  readonly callRepository: CallRepository;
  /** Told about every change of a call. Default: broadcast on the staff-only `calls.live` channel. */
  readonly callEvents: CallChangeListener;
  /** Speech-to-text for every call's audio (STT_PROVIDER); null = none. */
  readonly sttProvider: SttProvider | null;
  /** The conversation model (LLM_PROVIDER); null = none. Attached to calls once tools and guardrails exist (6.2–6.3). */
  readonly llmProvider: LlmProvider | null;
  /** Final transcript segments per call (PHI, redacted, TRANSCRIPT_RETENTION_DAYS) + the read audit. */
  readonly transcriptRepository: TranscriptRepository;
  /** Stores finals / broadcasts interims from STT; audited reads (GET /calls/:id/transcript). */
  readonly transcriptService: TranscriptService;
  /** Webhook event claims (SQL Server: dbo.IdempotencyKeys, shared by all instances). */
  readonly idempotencyStore: IdempotencyStore;
  readonly webhookProviders: WebhookProviderRegistry;
  readonly webhookHandlers: WebhookHandlerRegistry;
  /** Live WebSocket connections and channel subscriptions (this instance only). */
  readonly connectionManager: ConnectionManager;
  readonly chatRoomRepository: ChatRoomRepository;
  readonly chatMessageRepository: ChatMessageRepository;
  /** One-time WebSocket tickets (POST /api/v1/realtime/tickets → ?ticket=). SQL Server: dbo.RealtimeTickets. */
  readonly realtimeTicketStore: RealtimeTicketStore;
  /** Which users have an open chat connection (this instance only). */
  readonly presenceTracker: PresenceTracker;
  /**
   * The one Kysely instance (with its connection pool) when DATA_PROVIDER=sqlserver, else null.
   * SQL Server repositories share it. server.ts destroys it at shutdown.
   */
  readonly database: Kysely<Database> | null;
  /** Dependencies checked by GET /api/v1/health/ready. Empty with the memory provider. */
  readonly healthChecks: readonly HealthCheck[];
}

export function createDependencies(appConfig: AppConfig, overrides: Partial<AppDependencies> = {}): AppDependencies {
  // Creating Kysely opens nothing: the first query opens the first connection.
  const database =
    "database" in overrides
      ? (overrides.database ?? null)
      : appConfig.database.provider === "sqlserver"
        ? createDatabase(appConfig.database.sqlServer)
        : null;

  const doctorRepository =
    overrides.doctorRepository ?? (database === null ? new InMemoryDoctorRepository() : new SqlServerDoctorRepository(database));
  const connectionManager = overrides.connectionManager ?? new ConnectionManager();
  const patientRepository =
    overrides.patientRepository ?? (database === null ? new InMemoryPatientRepository() : new SqlServerPatientRepository(database));
  const callRepository =
    overrides.callRepository ?? (database === null ? new InMemoryCallRepository(patientRepository) : new SqlServerCallRepository(database));
  const transcriptOptions = { retentionMs: appConfig.speech.transcripts.retentionDays * 86_400_000 };
  const transcriptRepository =
    overrides.transcriptRepository ??
    (database === null
      ? new InMemoryTranscriptRepository(callRepository, transcriptOptions)
      : new SqlServerTranscriptRepository(database, transcriptOptions));

  const healthChecks: HealthCheck[] = [];
  if (database !== null) healthChecks.push(createDatabaseHealthCheck(database));
  // A voice agent that cannot hear is not ready: the local STT server is a dependency like the database.
  if (appConfig.speech.local !== null) healthChecks.push(createLocalSttHealthCheck(appConfig.speech.local.url));
  if (appConfig.agent.llm.ollama !== null) healthChecks.push(createOllamaHealthCheck(appConfig.agent.llm.ollama));
  if (appConfig.agent.llm.openai !== null) healthChecks.push(createOpenAiHealthCheck(appConfig.agent.llm.openai));

  return {
    database,
    healthChecks: overrides.healthChecks ?? healthChecks,
    doctorRepository,
    availabilityRepository:
      overrides.availabilityRepository ??
      (database === null ? new InMemoryAvailabilityRepository(doctorRepository) : new SqlServerAvailabilityRepository(database)),
    appointmentRepository:
      overrides.appointmentRepository ??
      (database === null ? new InMemoryAppointmentRepository(doctorRepository, patientRepository) : new SqlServerAppointmentRepository(database)),
    patientRepository,
    phiAccessLog:
      overrides.phiAccessLog ??
      (database === null ? new InMemoryPhiAccessLogRepository() : new SqlServerPhiAccessLogRepository(database)),
    authProvider: overrides.authProvider ?? createAuthProvider(appConfig),
    rateLimitStore: overrides.rateLimitStore ?? new InMemoryRateLimitStore(),
    idempotencyStore:
      overrides.idempotencyStore ??
      (database === null ? new InMemoryIdempotencyStore() : new SqlServerIdempotencyStore(database)),
    webhookProviders: overrides.webhookProviders ?? createWebhookProviders(appConfig),
    webhookHandlers: overrides.webhookHandlers ?? createDefaultWebhookHandlers(),
    connectionManager,
    chatRoomRepository:
      overrides.chatRoomRepository ??
      (database === null ? new InMemoryChatRoomRepository() : new SqlServerChatRoomRepository(database)),
    chatMessageRepository:
      overrides.chatMessageRepository ??
      (database === null ? new InMemoryChatMessageRepository() : new SqlServerChatMessageRepository(database)),
    realtimeTicketStore:
      overrides.realtimeTicketStore ??
      (database === null ? new InMemoryRealtimeTicketStore() : new SqlServerRealtimeTicketStore(database)),
    presenceTracker: overrides.presenceTracker ?? new PresenceTracker(),
    callRepository,
    callEvents: overrides.callEvents ?? createCallEventBroadcaster(connectionManager),
    sttProvider: overrides.sttProvider === undefined ? createSttProvider(appConfig.speech) : overrides.sttProvider,
    llmProvider: overrides.llmProvider === undefined ? createLlmProvider(appConfig.agent.llm) : overrides.llmProvider,
    transcriptRepository,
    transcriptService:
      overrides.transcriptService ??
      new TranscriptService({
        repository: transcriptRepository,
        calls: callRepository,
        publish: (callId, message) => connectionManager.broadcast(transcriptChannel(callId), message),
        redaction: appConfig.speech.transcripts.redaction,
        retentionDays: appConfig.speech.transcripts.retentionDays,
      }),
  };
}
