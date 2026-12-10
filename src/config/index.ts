import dotenv from "dotenv";

import {
  AUTH_MODES,
  DATA_PROVIDERS,
  DEV_TWILIO_ACCOUNT_SID,
  DEV_TWILIO_AUTH_TOKEN,
  DEV_WEBHOOK_SIGNING_SECRET,
  ENVIRONMENTS,
  LOG_LEVELS,
  type Environment,
} from "../constants/app.js";
import type {
  AgentConfig,
  AppConfig,
  DatabaseConfig,
  DeepgramConfig,
  LocalSttConfig,
  OllamaConfig,
  OpenAiConfig,
  SpeechConfig,
  SqlServerConfig,
  SttConfig,
  TelephonyConfig,
} from "../interfaces/app-config.interface.js";
import { LLM_PROVIDER_LANGUAGES, LLM_PROVIDERS } from "../modules/conversation/llm/llm.constants.js";
import { DEEPGRAM_DEFAULT_LISTEN_URL, LANGUAGE_TAG_PATTERN, LOCAL_STT_DEFAULT_URL, STT_PROVIDER_LANGUAGES, STT_PROVIDERS } from "../modules/speech/stt/stt.constants.js";
import { TRANSCRIPT_REDACTION_MODES } from "../modules/telephony/transcripts/transcript-redaction.js";
import { EnvReader, type EnvSource } from "./env-reader.js";

/**
 * Set by the test preload (tests/helpers/hermetic-env.ts): tests must give the same result on every
 * machine, whatever a developer's .env holds. Integration tests take only DB_* / TEST_DB_NAME from it.
 */
export const IGNORE_DOTENV_VARIABLE = "VOICE_SERVICE_IGNORE_DOTENV";

// Loads .env into process.env. Variables already set in the real environment win.
if (process.env[IGNORE_DOTENV_VARIABLE] !== "true") dotenv.config({ quiet: true });

const DEFAULT_DEV_CORS_ORIGINS = ["http://localhost:5173"];

/** An origin is scheme + host + optional port, with no path (e.g. https://app.example.com). */
function isValidOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function loadConfig(source: EnvSource = process.env): AppConfig {
  const env = new EnvReader(source);

  const nodeEnv = env.oneOf("NODE_ENV", ENVIRONMENTS, "development");
  const isProduction = nodeEnv === "production";
  const port = env.port("PORT", 3000);

  const config: AppConfig = {
    appName: env.string("APP_NAME", "AI Healthcare Voice Agent"),
    env: nodeEnv,
    isProduction,
    isDevelopment: nodeEnv === "development",
    logLevel: env.oneOf("LOG_LEVEL", LOG_LEVELS, isProduction ? "info" : "debug"),
    server: Object.freeze({
      host: env.string("HOST", "0.0.0.0"),
      port,
      trustProxyHops: env.integer("TRUST_PROXY_HOPS", { defaultValue: 0, min: 0, max: 10 }),
    }),
    cors: Object.freeze({
      origins: Object.freeze(
        env.list("CORS_ORIGIN", {
          // Production must list its allowed origins explicitly.
          ...(isProduction ? {} : { defaultValue: DEFAULT_DEV_CORS_ORIGINS }),
          validateItem: isValidOrigin,
          itemDescription: "an origin like https://app.example.com (no path or trailing slash)",
        }),
      ),
    }),
    auth: Object.freeze({
      mode: env.oneOf("AUTH_MODE", AUTH_MODES, isProduction ? "disabled" : "mock"),
    }),
    rateLimit: Object.freeze({
      windowMs: env.integer("RATE_LIMIT_WINDOW_MS", { defaultValue: 60_000, min: 1_000, max: 3_600_000 }),
      maxRequests: env.integer("RATE_LIMIT_MAX_REQUESTS", { defaultValue: 100, min: 1, max: 100_000 }),
    }),
    webhooks: Object.freeze({
      signingSecret:
        env.optionalSecret("WEBHOOK_SIGNING_SECRET", { minLength: 32 }) ??
        // Development convenience only. Production without a secret = provider disabled.
        (isProduction ? null : DEV_WEBHOOK_SIGNING_SECRET),
    }),
    realtime: Object.freeze({
      maxConnections: env.integer("REALTIME_MAX_CONNECTIONS", { defaultValue: 100, min: 1, max: 10_000 }),
      maxMessageBytes: env.integer("REALTIME_MAX_MESSAGE_BYTES", { defaultValue: 64 * 1024, min: 1024, max: 1024 * 1024 }),
      rateLimit: Object.freeze({
        maxMessages: env.integer("REALTIME_RATE_LIMIT_MAX_MESSAGES", { defaultValue: 100, min: 1, max: 10_000 }),
        windowMs: env.integer("REALTIME_RATE_LIMIT_WINDOW_MS", { defaultValue: 1_000, min: 100, max: 60_000 }),
      }),
      heartbeatIntervalMs: env.integer("REALTIME_HEARTBEAT_INTERVAL_MS", { defaultValue: 30_000, min: 100, max: 600_000 }),
      maxBufferedBytes: env.integer("REALTIME_MAX_BUFFERED_BYTES", {
        defaultValue: 1024 * 1024,
        min: 16 * 1024,
        max: 64 * 1024 * 1024,
      }),
      ticketTtlMs: env.integer("REALTIME_TICKET_TTL_MS", { defaultValue: 30_000, min: 1_000, max: 300_000 }),
    }),
    clinic: Object.freeze({ timeZone: loadClinicTimeZone(env) }),
    telephony: loadTelephonyConfig(env, nodeEnv, port),
    speech: loadSpeechConfig(env, isProduction),
    agent: loadAgentConfig(env, isProduction, nodeEnv),
    database: loadDatabaseConfig(env, nodeEnv),
  };

  if (isProduction) {
    applyProductionChecks(env, config);
  }

  env.assertValid();
  return Object.freeze(config);
}

/** "Region/City" style IANA names (and UTC). Fixed offsets like "+06:00" have no DST rules, so they are refused. */
const IANA_ZONE_PATTERN = /^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/;

/**
 * CLINIC_TIMEZONE: must be a time zone this Node.js (ICU) knows. Returned in its canonical
 * spelling (e.g. "asia/dhaka" → "Asia/Dhaka"), so comparisons and responses are consistent.
 */
function loadClinicTimeZone(env: EnvReader): string {
  const value = env.string("CLINIC_TIMEZONE", "Asia/Dhaka");
  if (IANA_ZONE_PATTERN.test(value)) {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      // Unknown zone: reported below.
    }
  }
  env.addIssue("CLINIC_TIMEZONE must be an IANA time zone such as Asia/Dhaka or America/New_York");
  return value;
}

const TWILIO_ACCOUNT_SID_PATTERN = /^AC[0-9a-f]{32}$/;
const TWILIO_API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/;
const TWILIO_TWIML_APP_SID_PATTERN = /^AP[0-9a-fA-F]{32}$/;

/**
 * Twilio: TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN (both or neither) and PUBLIC_BASE_URL.
 * Development without them uses fictional placeholders, so the simulators run with no account;
 * production without them = Twilio disabled. PUBLIC_BASE_URL defaults to this server in development.
 */
function loadTelephonyConfig(env: EnvReader, nodeEnv: Environment, port: number): TelephonyConfig {
  const isProduction = nodeEnv === "production";
  const accountSid = env.optionalString("TWILIO_ACCOUNT_SID");
  const authToken = env.optionalSecret("TWILIO_AUTH_TOKEN", { minLength: 32 });
  if (accountSid !== undefined && !TWILIO_ACCOUNT_SID_PATTERN.test(accountSid)) {
    env.addIssue('TWILIO_ACCOUNT_SID must be "AC" followed by 32 lowercase hex characters (Twilio Console → Account Info)');
  }
  if ((accountSid === undefined) !== (authToken === null)) {
    env.addIssue("Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN together (or neither)");
  }
  const twilio =
    accountSid !== undefined && authToken !== null
      ? Object.freeze({ accountSid, authToken })
      : isProduction
        ? null
        : Object.freeze({ accountSid: DEV_TWILIO_ACCOUNT_SID, authToken: DEV_TWILIO_AUTH_TOKEN });

  const publicBaseUrl = env.optionalString("PUBLIC_BASE_URL") ?? (isProduction ? "" : `http://localhost:${port}`);
  if (publicBaseUrl !== "" && !isValidOrigin(publicBaseUrl)) {
    env.addIssue("PUBLIC_BASE_URL must be an origin like https://clinic-dev.ngrok-free.app (no path or trailing slash)");
  }
  return Object.freeze({
    publicBaseUrl,
    twilio,
    maxMediaStreams: env.integer("TWILIO_MEDIA_MAX_STREAMS", { defaultValue: 20, min: 1, max: 1000 }),
    voiceSdk: loadVoiceSdkConfig(env, accountSid !== undefined && authToken !== null),
    devMediaEcho: env.boolean("DEV_MEDIA_ECHO", nodeEnv === "development"),
  });
}

/**
 * Browser test calls (Twilio Voice JS SDK): TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET +
 * TWILIO_TWIML_APP_SID, all three or none, and only with a real TWILIO_ACCOUNT_SID (a token for
 * the development placeholder account would be useless).
 */
function loadVoiceSdkConfig(env: EnvReader, hasRealTwilioAccount: boolean) {
  const apiKeySid = env.optionalString("TWILIO_API_KEY_SID");
  const apiKeySecret = env.optionalSecret("TWILIO_API_KEY_SECRET", { minLength: 16 });
  const twimlAppSid = env.optionalString("TWILIO_TWIML_APP_SID");
  const given = [apiKeySid !== undefined, apiKeySecret !== null, twimlAppSid !== undefined];
  if (given.every((isSet) => !isSet)) return null;
  if (!given.every(Boolean)) {
    env.addIssue("Set TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET and TWILIO_TWIML_APP_SID together (or none)");
  }
  if (apiKeySid !== undefined && !TWILIO_API_KEY_SID_PATTERN.test(apiKeySid)) {
    env.addIssue('TWILIO_API_KEY_SID must be "SK" followed by 32 hex characters (Twilio Console → API keys)');
  }
  if (twimlAppSid !== undefined && !TWILIO_TWIML_APP_SID_PATTERN.test(twimlAppSid)) {
    env.addIssue('TWILIO_TWIML_APP_SID must be "AP" followed by 32 hex characters (Twilio Console → TwiML Apps)');
  }
  if (!hasRealTwilioAccount) {
    env.addIssue("Browser test calls (TWILIO_API_KEY_*) need TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN as well");
  }
  return apiKeySid !== undefined && apiKeySecret !== null && twimlAppSid !== undefined ? Object.freeze({ apiKeySid, apiKeySecret, twimlAppSid }) : null;
}

/**
 * Speech-to-text (Phase 5): STT_PROVIDER + STT_LANGUAGE. The language must be one the provider
 * lists (decision D9: English now; Bangla later, per provider).
 */
function loadSttConfig(env: EnvReader, isProduction: boolean): SttConfig {
  const provider = env.oneOf("STT_PROVIDER", STT_PROVIDERS, isProduction ? "none" : "simulated");
  const language = env.string("STT_LANGUAGE", "en");
  if (!LANGUAGE_TAG_PATTERN.test(language)) {
    env.addIssue('STT_LANGUAGE must be a BCP 47 language tag such as "en" or "bn"');
  } else if (provider !== "none" && !STT_PROVIDER_LANGUAGES[provider].includes(language)) {
    env.addIssue(`STT_LANGUAGE "${language}" is not supported by STT_PROVIDER=${provider} (supported: ${STT_PROVIDER_LANGUAGES[provider].join(", ")})`);
  }
  return Object.freeze({ provider, language });
}

function loadSpeechConfig(env: EnvReader, isProduction: boolean): SpeechConfig {
  const stt = loadSttConfig(env, isProduction);
  return Object.freeze({
    stt,
    deepgram: stt.provider === "deepgram" ? loadDeepgramConfig(env, isProduction) : null,
    local: stt.provider === "local" ? loadLocalSttConfig(env) : null,
    // Decision D11: transcripts are kept (redacted), call audio never; 30 days unless you choose otherwise.
    transcripts: Object.freeze({
      redaction: env.oneOf("TRANSCRIPT_REDACTION", TRANSCRIPT_REDACTION_MODES, "standard"),
      retentionDays: env.integer("TRANSCRIPT_RETENTION_DAYS", { defaultValue: 30, min: 1, max: 3650 }),
    }),
  });
}

/** Letters (any script), digits, spaces and . , ' & ( ) - : it is read aloud and goes into the prompt. */
const CLINIC_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .,'&()-]{0,79}$/u;

/**
 * The voice agent (Phase 6): the clinic's name and the conversation model. LLM_LANGUAGE must be
 * one the provider lists (decision D9, as for STT).
 */
function loadAgentConfig(env: EnvReader, isProduction: boolean, nodeEnv: string): AgentConfig {
  const clinicName = env.string("CLINIC_NAME", "the clinic").trim();
  if (!CLINIC_NAME_PATTERN.test(clinicName)) {
    env.addIssue("CLINIC_NAME must be 1–80 characters: letters, digits, spaces and . , ' & ( ) -");
  }
  const provider = env.oneOf("LLM_PROVIDER", LLM_PROVIDERS, isProduction ? "none" : "simulated");
  const language = env.string("LLM_LANGUAGE", "en");
  if (!LANGUAGE_TAG_PATTERN.test(language)) {
    env.addIssue('LLM_LANGUAGE must be a BCP 47 language tag such as "en" or "bn"');
  } else if (provider !== "none" && !LLM_PROVIDER_LANGUAGES[provider].includes(language)) {
    env.addIssue(`LLM_LANGUAGE "${language}" is not supported by LLM_PROVIDER=${provider} (supported: ${LLM_PROVIDER_LANGUAGES[provider].join(", ")})`);
  }
  return Object.freeze({
    clinicName,
    onCalls: env.boolean("AGENT_ON_CALLS", nodeEnv === "development"),
    llm: Object.freeze({
      provider,
      language,
      maxOutputTokens: env.integer("LLM_MAX_OUTPUT_TOKENS", { defaultValue: 256, min: 32, max: 4096 }),
      maxToolRounds: env.integer("LLM_MAX_TOOL_ROUNDS", { defaultValue: 4, min: 1, max: 10 }),
      // A CPU model needs ~20 s for a turn with a tool round (measured at 6.4); a cloud model ~2 s.
      turnTimeoutMs: env.integer("LLM_TURN_TIMEOUT_MS", { defaultValue: provider === "ollama" ? 60_000 : 20_000, min: 2_000, max: 120_000 }),
      inputUsdPerMillion: env.decimal("LLM_INPUT_USD_PER_MILLION", { defaultValue: 0, min: 0, max: 1000 }),
      outputUsdPerMillion: env.decimal("LLM_OUTPUT_USD_PER_MILLION", { defaultValue: 0, min: 0, max: 1000 }),
      ollama: provider === "ollama" ? loadOllamaConfig(env) : null,
      openai: provider === "openai" ? loadOpenAiConfig(env) : null,
    }),
    limits: Object.freeze({
      maxTurns: env.integer("AGENT_MAX_TURNS", { defaultValue: 40, min: 1, max: 500 }),
      maxTokens: env.integer("AGENT_MAX_CALL_TOKENS", { defaultValue: 150_000, min: 1_000, max: 5_000_000 }),
      maxCostUsd: env.decimal("AGENT_MAX_CALL_COST_USD", { defaultValue: 0.5, min: 0, max: 100 }),
      maxDurationMs: env.integer("AGENT_MAX_CALL_MS", { defaultValue: 20 * 60_000, min: 60_000, max: 4 * 60 * 60_000 }),
    }),
  });
}

const OLLAMA_MODEL_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
/** Ollama's keep_alive: a duration ("30m", "1h", "300s") or -1 (keep loaded). */
const OLLAMA_KEEP_ALIVE_PATTERN = /^(?:-1|0|\d{1,6}(?:ms|s|m|h))$/;

/** LLM_PROVIDER=ollama: a local model; the conversation (PHI) stays on loopback or goes over TLS. */
function loadOllamaConfig(env: EnvReader): OllamaConfig {
  const url = env.string("OLLAMA_URL", "http://127.0.0.1:11434");
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  const staysPrivate = parsed !== null && (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)));
  if (parsed === null || !staysPrivate || parsed.search !== "" || parsed.username !== "" || parsed.password !== "" || !["", "/"].includes(parsed.pathname)) {
    env.addIssue("OLLAMA_URL must be an https:// URL, or http:// to a loopback host (127.0.0.1, localhost, [::1]), without a path, query string or credentials");
  }
  const model = env.string("OLLAMA_MODEL", "qwen3:4b-instruct");
  if (!OLLAMA_MODEL_PATTERN.test(model)) env.addIssue('OLLAMA_MODEL must be an Ollama model name such as "qwen3:4b-instruct"');
  const keepAlive = env.string("OLLAMA_KEEP_ALIVE", "30m");
  if (!OLLAMA_KEEP_ALIVE_PATTERN.test(keepAlive)) env.addIssue('OLLAMA_KEEP_ALIVE must be a duration such as "30m", "1h" or "300s" (or -1)');
  return Object.freeze({ url, model, keepAlive });
}

const OPENAI_MODEL_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;

/**
 * LLM_PROVIDER=openai: the key and the model are required (no default model: D10 picks it at 9.4,
 * and model names change). OPENAI_BASE_URL may point at another server speaking the same API; the
 * conversation (PHI) then stays on loopback or goes over TLS, like OLLAMA_URL.
 */
function loadOpenAiConfig(env: EnvReader): OpenAiConfig {
  const apiKey = env.optionalSecret("OPENAI_API_KEY", { minLength: 20 });
  if (apiKey === null) env.addIssue("OPENAI_API_KEY is required when LLM_PROVIDER=openai (platform.openai.com → API keys)");
  const baseUrl = env.string("OPENAI_BASE_URL", "https://api.openai.com/v1");
  let parsed: URL | null = null;
  try {
    parsed = new URL(baseUrl);
  } catch {
    parsed = null;
  }
  const staysPrivate = parsed !== null && (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)));
  if (parsed === null || !staysPrivate || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    env.addIssue("OPENAI_BASE_URL must be an https:// URL, or http:// to a loopback host (127.0.0.1, localhost, [::1]), without a query string or credentials");
  }
  const model = env.optionalString("OPENAI_MODEL") ?? "";
  if (!OPENAI_MODEL_PATTERN.test(model)) env.addIssue('OPENAI_MODEL is required when LLM_PROVIDER=openai: a model name such as "gpt-4.1-mini" (decision D10, Phase 9.4)');
  const temperature = env.optionalString("OPENAI_TEMPERATURE")?.trim().toLowerCase() === "default" ? null : env.decimal("OPENAI_TEMPERATURE", { defaultValue: 0, min: 0, max: 2 });
  return Object.freeze({ apiKey: apiKey ?? "", baseUrl, model, temperature });
}

const DEEPGRAM_MODEL_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** STT_PROVIDER=deepgram: DEEPGRAM_API_KEY is required; the other settings have defaults. */
function loadDeepgramConfig(env: EnvReader, isProduction: boolean): DeepgramConfig {
  const apiKey = env.optionalSecret("DEEPGRAM_API_KEY", { minLength: 20 });
  if (apiKey === null) env.addIssue("DEEPGRAM_API_KEY is required when STT_PROVIDER=deepgram (Deepgram Console → API Keys)");
  const model = env.string("DEEPGRAM_MODEL", "nova-3");
  if (!DEEPGRAM_MODEL_PATTERN.test(model)) env.addIssue('DEEPGRAM_MODEL must be a Deepgram model name such as "nova-3"');
  const listenUrl = env.string("DEEPGRAM_LISTEN_URL", DEEPGRAM_DEFAULT_LISTEN_URL);
  let url: URL | null = null;
  try {
    url = new URL(listenUrl);
  } catch {
    url = null;
  }
  const allowed = isProduction ? ["wss:"] : ["wss:", "ws:"];
  if (url === null || !allowed.includes(url.protocol) || url.search !== "" || url.username !== "" || url.password !== "") {
    env.addIssue(`DEEPGRAM_LISTEN_URL must be a ${isProduction ? "wss://" : "wss:// (or ws:// outside production)"} URL without a query string or credentials`);
  }
  return Object.freeze({
    apiKey: apiKey ?? "",
    model,
    listenUrl,
    endpointingMs: env.integer("DEEPGRAM_ENDPOINTING_MS", { defaultValue: 300, min: 10, max: 5000 }),
    utteranceEndMs: env.integer("DEEPGRAM_UTTERANCE_END_MS", { defaultValue: 1000, min: 1000, max: 5000 }),
  });
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * STT_PROVIDER=local: the whisper-server URL and the utterance timings. Call audio is PHI, so it may
 * travel over plain http only to this machine (a loopback host); any other host needs https.
 */
function loadLocalSttConfig(env: EnvReader): LocalSttConfig {
  const url = env.string("LOCAL_STT_URL", LOCAL_STT_DEFAULT_URL);
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  const staysPrivate = parsed !== null && (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)));
  if (parsed === null || !staysPrivate || parsed.search !== "" || parsed.username !== "" || parsed.password !== "") {
    env.addIssue("LOCAL_STT_URL must be an https:// URL, or http:// to a loopback host (127.0.0.1, localhost, [::1]), without a query string or credentials");
  }
  return Object.freeze({
    url,
    timeoutMs: env.integer("LOCAL_STT_TIMEOUT_MS", { defaultValue: 15_000, min: 1000, max: 120_000 }),
    endpointingMs: env.integer("LOCAL_STT_ENDPOINTING_MS", { defaultValue: 500, min: 200, max: 3000 }),
    maxUtteranceMs: env.integer("LOCAL_STT_MAX_UTTERANCE_MS", { defaultValue: 10_000, min: 2000, max: 30_000 }),
  });
}

/** SQL Server identifiers we accept for database names: no brackets, quotes or spaces. */
const DATABASE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * DATA_PROVIDER decides whether any DB_* variable is read at all: with "memory" they are
 * ignored, so a fresh clone runs (and `npm test` passes) without a database.
 */
function loadDatabaseConfig(env: EnvReader, nodeEnv: Environment): DatabaseConfig {
  const provider = env.oneOf("DATA_PROVIDER", DATA_PROVIDERS, nodeEnv === "production" ? "sqlserver" : "memory");
  if (provider === "memory") return Object.freeze({ provider });

  // Tests read TEST_DB_NAME and never DB_NAME, so no test run can touch the development database.
  const isTest = nodeEnv === "test";
  const databaseVariable = isTest ? "TEST_DB_NAME" : "DB_NAME";
  const database = env.string(databaseVariable);
  if (database !== "" && !DATABASE_NAME_PATTERN.test(database)) {
    env.addIssue(`${databaseVariable} may only contain letters, digits, "_" and "-" (max 128)`);
  }
  if (isTest && database !== "") {
    if (!/test/i.test(database)) {
      env.addIssue('TEST_DB_NAME must contain "test": integration tests create and drop tables');
    }
    if (database === env.optionalString("DB_NAME")) {
      env.addIssue("TEST_DB_NAME must be different from DB_NAME");
    }
  }

  const pool = {
    min: env.integer("DB_POOL_MIN", { defaultValue: 0, min: 0, max: 100 }),
    max: env.integer("DB_POOL_MAX", { defaultValue: 10, min: 1, max: 100 }),
  };
  if (pool.min > pool.max) {
    env.addIssue("DB_POOL_MIN must not be greater than DB_POOL_MAX");
  }

  const host = env.string("DB_HOST");
  // SSMS-style "HOST\INSTANCE" names need the SQL Browser service. tedious would silently
  // drop the "\INSTANCE" part and connect to whatever listens on DB_PORT of HOST.
  if (/[\\/\s]/.test(host)) {
    env.addIssue("DB_HOST must be a host name or IP address only (no \\INSTANCE); put the instance's TCP port in DB_PORT");
  }

  const sqlServer: SqlServerConfig = {
    host,
    port: env.port("DB_PORT", 1433),
    database,
    user: env.string("DB_USER"),
    password: env.secret("DB_PASSWORD"),
    encrypt: env.boolean("DB_ENCRYPT", true),
    trustServerCertificate: env.boolean("DB_TRUST_SERVER_CERTIFICATE", false),
    pool: Object.freeze(pool),
    connectTimeoutMs: env.integer("DB_CONNECT_TIMEOUT_MS", { defaultValue: 15_000, min: 1_000, max: 120_000 }),
    requestTimeoutMs: env.integer("DB_REQUEST_TIMEOUT_MS", { defaultValue: 15_000, min: 1_000, max: 600_000 }),
  };
  return Object.freeze({ provider, sqlServer: Object.freeze(sqlServer) });
}

/** Rules that make an otherwise valid configuration unsafe for production. */
function applyProductionChecks(env: EnvReader, appConfig: AppConfig): void {
  if (appConfig.auth.mode === "mock") {
    env.addIssue("AUTH_MODE=mock is development-only and is not allowed in production");
  }
  if (appConfig.cors.origins.some((origin) => !origin.startsWith("https://"))) {
    env.addIssue("CORS_ORIGIN must only contain https:// origins in production");
  }
  if (appConfig.webhooks.signingSecret === DEV_WEBHOOK_SIGNING_SECRET) {
    env.addIssue("WEBHOOK_SIGNING_SECRET must not be the development placeholder in production");
  }
  const { twilio, publicBaseUrl } = appConfig.telephony;
  if (twilio !== null) {
    if (twilio.authToken === DEV_TWILIO_AUTH_TOKEN || twilio.accountSid === DEV_TWILIO_ACCOUNT_SID) {
      env.addIssue("TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN must not be the development placeholders in production");
    }
    if (!publicBaseUrl.startsWith("https://")) {
      env.addIssue("PUBLIC_BASE_URL is required in production when Twilio is enabled and must start with https://");
    }
  }
  if (appConfig.speech.stt.provider === "simulated") {
    env.addIssue("STT_PROVIDER=simulated is for development and tests; production needs a real provider or none");
  }
  if (appConfig.agent.llm.provider === "simulated") {
    env.addIssue("LLM_PROVIDER=simulated is for development and tests; production needs a real provider or none");
  }
  if (appConfig.agent.onCalls) {
    env.addIssue("AGENT_ON_CALLS answers calls in text only (the agent cannot speak before Phase 7): not allowed in production yet");
  }
  if (appConfig.telephony.devMediaEcho) {
    env.addIssue("DEV_MEDIA_ECHO is a development test tool and must not be true in production");
  }
  const { database } = appConfig;
  if (database.provider !== "sqlserver") {
    env.addIssue("DATA_PROVIDER must be sqlserver in production (in-memory data is lost on restart)");
  } else {
    if (!database.sqlServer.encrypt) {
      env.addIssue("DB_ENCRYPT must be true in production (patient data must be encrypted in transit)");
    }
    if (database.sqlServer.trustServerCertificate) {
      env.addIssue("DB_TRUST_SERVER_CERTIFICATE=true is development-only and is not allowed in production");
    }
  }
}

/** Validated configuration, created once when this module is first imported. */
export const config = loadConfig();

/**
 * Non-sensitive view of the configuration that is safe to log.
 * When API keys are added later, they must never be added here.
 */
export function getLoggableConfig(appConfig: AppConfig = config): Record<string, unknown> {
  return {
    appName: appConfig.appName,
    env: appConfig.env,
    logLevel: appConfig.logLevel,
    host: appConfig.server.host,
    port: appConfig.server.port,
    trustProxyHops: appConfig.server.trustProxyHops,
    corsOrigins: appConfig.cors.origins,
    authMode: appConfig.auth.mode,
    rateLimit: `${appConfig.rateLimit.maxRequests} requests / ${appConfig.rateLimit.windowMs} ms`,
    // Report only whether a secret exists, never the secret itself.
    webhookSigning: appConfig.webhooks.signingSecret === null ? "disabled" : "configured",
    realtime: {
      maxConnections: appConfig.realtime.maxConnections,
      maxMessageBytes: appConfig.realtime.maxMessageBytes,
      rateLimit: `${appConfig.realtime.rateLimit.maxMessages} messages / ${appConfig.realtime.rateLimit.windowMs} ms`,
      heartbeatIntervalMs: appConfig.realtime.heartbeatIntervalMs,
      ticketTtlMs: appConfig.realtime.ticketTtlMs,
    },
    clinicTimeZone: appConfig.clinic.timeZone,
    telephony: {
      publicBaseUrl: appConfig.telephony.publicBaseUrl,
      // Never the token: only whether Twilio is on, and whether it is the development placeholder.
      twilio:
        appConfig.telephony.twilio === null
          ? "disabled"
          : appConfig.telephony.twilio.authToken === DEV_TWILIO_AUTH_TOKEN
            ? "development placeholder (simulators only)"
            : "configured",
      maxMediaStreams: appConfig.telephony.maxMediaStreams,
      // Never the API key secret: only whether browser test calls are set up.
      browserTestCalls: appConfig.telephony.voiceSdk === null ? "disabled" : "configured",
      devMediaEcho: appConfig.telephony.devMediaEcho,
    },
    speech: {
      sttProvider: appConfig.speech.stt.provider,
      sttLanguage: appConfig.speech.stt.language,
      transcriptRedaction: appConfig.speech.transcripts.redaction,
      transcriptRetentionDays: appConfig.speech.transcripts.retentionDays,
      // Never the API key: the model and host only.
      ...(appConfig.speech.deepgram === null
        ? {}
        : { deepgram: { model: appConfig.speech.deepgram.model, host: new URL(appConfig.speech.deepgram.listenUrl).host } }),
      ...(appConfig.speech.local === null
        ? {}
        : {
            local: {
              host: new URL(appConfig.speech.local.url).host,
              endpointingMs: appConfig.speech.local.endpointingMs,
              maxUtteranceMs: appConfig.speech.local.maxUtteranceMs,
            },
          }),
    },
    agent: {
      clinicName: appConfig.agent.clinicName,
      onCalls: appConfig.agent.onCalls,
      llmProvider: appConfig.agent.llm.provider,
      llmLanguage: appConfig.agent.llm.language,
      maxOutputTokens: appConfig.agent.llm.maxOutputTokens,
      maxToolRounds: appConfig.agent.llm.maxToolRounds,
      turnTimeoutMs: appConfig.agent.llm.turnTimeoutMs,
      inputUsdPerMillion: appConfig.agent.llm.inputUsdPerMillion,
      outputUsdPerMillion: appConfig.agent.llm.outputUsdPerMillion,
      limits: appConfig.agent.limits,
      ...(appConfig.agent.llm.ollama === null
        ? {}
        : { ollama: { host: new URL(appConfig.agent.llm.ollama.url).host, model: appConfig.agent.llm.ollama.model, keepAlive: appConfig.agent.llm.ollama.keepAlive } }),
      // Never the key.
      ...(appConfig.agent.llm.openai === null
        ? {}
        : { openai: { host: new URL(appConfig.agent.llm.openai.baseUrl).host, model: appConfig.agent.llm.openai.model, temperature: appConfig.agent.llm.openai.temperature } }),
    },
    database: getLoggableDatabaseConfig(appConfig.database),
  };
}

/** Where the app connects, without the password (DB_PASSWORD is never part of any log). */
export function getLoggableDatabaseConfig(database: DatabaseConfig): Record<string, unknown> {
  if (database.provider === "memory") return { provider: "memory" };
  const { host, port, database: name, user, encrypt, trustServerCertificate, pool, connectTimeoutMs, requestTimeoutMs } =
    database.sqlServer;
  return {
    provider: "sqlserver",
    host,
    port,
    database: name,
    user,
    encrypt,
    trustServerCertificate,
    pool: `${pool.min}-${pool.max} connections`,
    connectTimeoutMs,
    requestTimeoutMs,
  };
}

export default config;
