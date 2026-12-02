import dotenv from "dotenv";

import { ENVIRONMENTS, LOG_LEVELS } from "../constants/app.js";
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
  };

  env.assertValid();
  return Object.freeze(config);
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
    corsOrigins: appConfig.cors.origins,
  };
}

export default config;
