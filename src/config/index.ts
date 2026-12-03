import dotenv from "dotenv";

import { AUTH_MODES, DEV_WEBHOOK_SIGNING_SECRET, ENVIRONMENTS, LOG_LEVELS } from "../constants/app.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { EnvReader, type EnvSource } from "./env-reader.js";

// Loads .env into process.env. Variables already set in the real environment win.
dotenv.config({ quiet: true });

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

  const config: AppConfig = {
    appName: env.string("APP_NAME", "AI Healthcare Voice Agent"),
    env: nodeEnv,
    isProduction,
    isDevelopment: nodeEnv === "development",
    logLevel: env.oneOf("LOG_LEVEL", LOG_LEVELS, isProduction ? "info" : "debug"),
    server: Object.freeze({
      host: env.string("HOST", "0.0.0.0"),
      port: env.port("PORT", 3000),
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
  };

  if (isProduction) {
    applyProductionChecks(env, config);
  }

  env.assertValid();
  return Object.freeze(config);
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
  };
}

export default config;
