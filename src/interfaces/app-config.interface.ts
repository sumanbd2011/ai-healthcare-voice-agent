import type { AuthMode, Environment, LogLevel } from "../constants/app.js";
import type { LlmProviderName } from "../modules/conversation/llm/llm.constants.js";
import type { SttProviderName } from "../modules/speech/stt/stt.constants.js";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  /** Number of reverse proxies in front of the app (0 = none). Affects req.ip and rate limiting. */
  readonly trustProxyHops: number;
}

export interface CorsConfig {
  readonly origins: readonly string[];
}

export interface AuthConfig {
  readonly mode: AuthMode;
}

export interface RateLimitConfig {
  readonly windowMs: number;
  readonly maxRequests: number;
}

export interface WebhookConfig {
  /** Shared secret for the generic HMAC webhook provider. `null` disables that provider. */
  readonly signingSecret: string | null;
}

export interface ClinicConfig {
  /**
   * IANA time zone of the clinic (CLINIC_TIMEZONE, default Asia/Dhaka), e.g. "America/New_York".
   * Working hours are wall-clock times in this zone; everything stored is UTC.
   */
  readonly timeZone: string;
}

export interface RealtimeConfig {
  /** Simultaneous WebSocket connections per server instance. Further upgrades get 503. */
  readonly maxConnections: number;
  /** Largest accepted WebSocket message; bigger ones close the connection with 1009. */
  readonly maxMessageBytes: number;
  /** Per-connection message rate limit: `maxMessages` per `windowMs`. */
  readonly rateLimit: { readonly maxMessages: number; readonly windowMs: number };
  /** Ping interval; a connection that misses one full interval is terminated. */
  readonly heartbeatIntervalMs: number;
  /** Backpressure threshold for unsent bytes queued on one socket. */
  readonly maxBufferedBytes: number;
  /** Lifetime of a one-time WebSocket ticket (POST /api/v1/realtime/tickets). */
  readonly ticketTtlMs: number;
}

export interface TwilioConfig {
  /** "AC" + 32 hex. Webhooks for another account are refused (403). */
  readonly accountSid: string;
  /** Signs every webhook and Media Streams handshake (HMAC-SHA1). Never logged or returned. */
  readonly authToken: string;
}

/**
 * Browser test calls (Twilio Voice JS SDK, development only): an API key signs short-lived access
 * tokens; the TwiML App routes the browser's call to our voice webhook.
 */
export interface VoiceSdkConfig {
  /** "SK" + 32 hex. */
  readonly apiKeySid: string;
  /** Signs the access tokens (HS256). Never logged or returned. */
  readonly apiKeySecret: string;
  /** "AP" + 32 hex: the TwiML App whose Voice URL is our /telephony/twilio/voice webhook. */
  readonly twimlAppSid: string;
}

export interface TelephonyConfig {
  /**
   * The public origin Twilio calls (PUBLIC_BASE_URL), e.g. https://clinic-dev.ngrok-free.app.
   * Twilio signs the URL IT called, so signatures are checked against this origin + the path,
   * never against Host / X-Forwarded-* (which anyone can send).
   */
  readonly publicBaseUrl: string;
  /** null = Twilio disabled: its webhooks answer 404 and media upgrades are refused. */
  readonly twilio: TwilioConfig | null;
  /** Simultaneous Media Streams per instance (one per live call). Further upgrades get 503. */
  readonly maxMediaStreams: number;
  /** null = browser test calls are off (POST /telephony/browser-calls/token answers 503). */
  readonly voiceSdk: VoiceSdkConfig | null;
  /**
   * DEV_MEDIA_ECHO (development default true; refused in production): until the voice agent exists,
   * every Media Stream plays each caller utterance back (step 5.1), so a test call can be heard.
   */
  readonly devMediaEcho: boolean;
}

/** Connection settings for SQL Server (only present when DATA_PROVIDER=sqlserver). */
export interface SqlServerConfig {
  readonly host: string;
  readonly port: number;
  /** DB_NAME, or TEST_DB_NAME when NODE_ENV=test (tests can never reach the development database). */
  readonly database: string;
  readonly user: string;
  /** Never logged, never returned. `getLoggableConfig` leaves it out. */
  readonly password: string;
  /** TLS on the wire. Required in production. */
  readonly encrypt: boolean;
  /** Accept a self-signed server certificate. Development only (rejected in production). */
  readonly trustServerCertificate: boolean;
  readonly pool: { readonly min: number; readonly max: number };
  /** How long opening one connection (TCP + TLS + login) may take. */
  readonly connectTimeoutMs: number;
  /** How long one query may run before tedious cancels it. */
  readonly requestTimeoutMs: number;
}

/**
 * A discriminated union: `sqlServer` exists only when `provider` is "sqlserver",
 * so TypeScript forces a check before anyone can read connection settings.
 */
export type DatabaseConfig =
  | { readonly provider: "memory" }
  | { readonly provider: "sqlserver"; readonly sqlServer: SqlServerConfig };

/** Fully validated application configuration. Built once at startup and frozen. */
export interface SttConfig {
  /** STT_PROVIDER: "none" (production default), "simulated" (development/test default; refused in production), "local" or "deepgram". */
  readonly provider: SttProviderName;
  /** STT_LANGUAGE (BCP 47, default "en", decision D9): must be one the provider supports. */
  readonly language: string;
}

/** Deepgram streaming STT (only when STT_PROVIDER=deepgram). */
export interface DeepgramConfig {
  /** DEEPGRAM_API_KEY: sent only in the Authorization header; never logged or returned. */
  readonly apiKey: string;
  /** DEEPGRAM_MODEL (default nova-3). */
  readonly model: string;
  /** DEEPGRAM_LISTEN_URL (default wss://api.deepgram.com/v1/listen; ws:// only outside production, for the fake server in tests). */
  readonly listenUrl: string;
  /** DEEPGRAM_ENDPOINTING_MS: quiet that ends an utterance (Deepgram `endpointing`, default 300). */
  readonly endpointingMs: number;
  /** DEEPGRAM_UTTERANCE_END_MS: the fallback end of utterance from word timings (`utterance_end_ms`, 1000–5000, default 1000). */
  readonly utteranceEndMs: number;
}

/** Local speech-to-text through whisper.cpp's `whisper-server` (only when STT_PROVIDER=local). */
export interface LocalSttConfig {
  /** LOCAL_STT_URL (default http://127.0.0.1:8178/inference): plain http only to a loopback host (call audio is PHI). */
  readonly url: string;
  /** LOCAL_STT_TIMEOUT_MS: one utterance's request (default 15000). */
  readonly timeoutMs: number;
  /** LOCAL_STT_ENDPOINTING_MS: quiet that ends an utterance (default 500). */
  readonly endpointingMs: number;
  /** LOCAL_STT_MAX_UTTERANCE_MS: longer speech is cut into pieces this long (default 10000; keep it within the server's `-ac` window). */
  readonly maxUtteranceMs: number;
}

/** Stored call transcripts (decision D11). */
export interface TranscriptConfig {
  /** TRANSCRIPT_REDACTION: standard (card + ID numbers) or strict (also every 4+ digit run). */
  readonly redaction: "standard" | "strict";
  /** TRANSCRIPT_RETENTION_DAYS (1–3650, default 30): segments older than this are deleted. */
  readonly retentionDays: number;
}

export interface SpeechConfig {
  readonly stt: SttConfig;
  /** null unless STT_PROVIDER=deepgram. */
  readonly deepgram: DeepgramConfig | null;
  /** null unless STT_PROVIDER=local. */
  readonly local: LocalSttConfig | null;
  readonly transcripts: TranscriptConfig;
}

/** The conversation model (Phase 6). */
/** LLM_PROVIDER=ollama (step 6.4). */
export interface OllamaConfig {
  /** OLLAMA_URL (default http://127.0.0.1:11434): https, or plain http only to a loopback host (the conversation is PHI). */
  readonly url: string;
  /** OLLAMA_MODEL (default qwen3:4b-instruct, decision D10). */
  readonly model: string;
  /** OLLAMA_KEEP_ALIVE (default 30m): how long Ollama keeps the model loaded after a request. */
  readonly keepAlive: string;
}

/** LLM_PROVIDER=openai (step 6.5; live use and the model choice: Phase 9.4). */
export interface OpenAiConfig {
  /** OPENAI_API_KEY (secret): only in the Authorization header, never logged. */
  readonly apiKey: string;
  /** OPENAI_BASE_URL (default https://api.openai.com/v1): https, or plain http only to a loopback host (a compatible local server). */
  readonly baseUrl: string;
  /** OPENAI_MODEL (required: decision D10, chosen at 9.4 by measured latency and price). */
  readonly model: string;
  /** OPENAI_TEMPERATURE (default 0; "default" = not sent, for models that accept only their own). */
  readonly temperature: number | null;
}

export interface LlmConfig {
  /** LLM_PROVIDER: none | simulated | ollama | openai. */
  readonly provider: LlmProviderName;
  /** LLM_LANGUAGE (BCP 47, default en): one the provider supports (D9). */
  readonly language: string;
  /** LLM_MAX_OUTPUT_TOKENS (default 256): per model request. Spoken replies are one or two sentences. */
  readonly maxOutputTokens: number;
  /** LLM_MAX_TOOL_ROUNDS (default 4): tool rounds per turn before the fallback reply. */
  readonly maxToolRounds: number;
  /** LLM_TURN_TIMEOUT_MS (default 20000; 60000 with ollama): one whole turn, every model request and tool call included. */
  readonly turnTimeoutMs: number;
  /** LLM_INPUT_USD_PER_MILLION (default 0: local/simulated cost nothing): price of a million prompt tokens. */
  readonly inputUsdPerMillion: number;
  /** LLM_OUTPUT_USD_PER_MILLION (default 0): price of a million generated tokens. */
  readonly outputUsdPerMillion: number;
  /** null unless LLM_PROVIDER=ollama. */
  readonly ollama: OllamaConfig | null;
  /** null unless LLM_PROVIDER=openai. */
  readonly openai: OpenAiConfig | null;
}

/** Per-call guardrails (step 6.3): reaching one hands the call to staff. Checked before each turn. */
export interface CallLimitsConfig {
  /** AGENT_MAX_TURNS (default 40): the caller's turns the agent answers in one call. */
  readonly maxTurns: number;
  /** AGENT_MAX_CALL_TOKENS (default 150000): prompt + generated tokens over the whole call. */
  readonly maxTokens: number;
  /** AGENT_MAX_CALL_COST_USD (default 0.5; 0 = no cost limit): estimated model cost of one call (from the prices above). */
  readonly maxCostUsd: number;
  /** AGENT_MAX_CALL_MS (default 20 minutes): how long the agent handles one call. */
  readonly maxDurationMs: number;
}

/** The voice agent (Phase 6 on). */
export interface AgentConfig {
  /** CLINIC_NAME (default "the clinic"): how the receptionist names the clinic. */
  readonly clinicName: string;
  /**
   * AGENT_ON_CALLS (default true in development, false in test; refused in production until the
   * agent can speak, Phase 7): the receptionist answers live calls in TEXT mode (step 6.6). Needs a
   * speech-to-text and a conversation provider.
   */
  readonly onCalls: boolean;
  readonly llm: LlmConfig;
  readonly limits: CallLimitsConfig;
}

export interface AppConfig {
  readonly appName: string;
  readonly env: Environment;
  readonly isProduction: boolean;
  readonly isDevelopment: boolean;
  readonly logLevel: LogLevel;
  readonly server: ServerConfig;
  readonly cors: CorsConfig;
  readonly auth: AuthConfig;
  readonly rateLimit: RateLimitConfig;
  readonly webhooks: WebhookConfig;
  readonly realtime: RealtimeConfig;
  readonly clinic: ClinicConfig;
  readonly telephony: TelephonyConfig;
  readonly speech: SpeechConfig;
  readonly agent: AgentConfig;
  readonly database: DatabaseConfig;
}
