import { config } from "../config/index.js";
import type { LogLevel } from "../constants/app.js";
import { redactSensitive } from "./redact.js";
import { getRequestContext } from "./request-context.js";

type LogMeta = Record<string, unknown>;

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const CONSOLE_METHOD: Record<LogLevel, (...args: unknown[]) => void> = {
  debug: console.debug,
  info: console.info,
  warn: console.warn,
  error: console.error,
};

function write(level: LogLevel, message: string, meta?: LogMeta): void {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[config.logLevel]) return;

  const timestamp = new Date().toISOString();
  // Every line logged while handling a request carries that request's correlation ID.
  const requestId = getRequestContext()?.requestId;
  const fullMeta = requestId === undefined ? meta : { requestId, ...meta };
  const safeMeta = fullMeta === undefined ? undefined : redactSensitive(fullMeta);

  // Production: one JSON object per line for log collectors. Development: human-readable.
  const line = config.isProduction
    ? JSON.stringify({ timestamp, level, message, ...safeMeta })
    : `${timestamp} ${level.toUpperCase().padEnd(5)} ${message}${
        safeMeta === undefined ? "" : ` ${JSON.stringify(safeMeta)}`
      }`;

  CONSOLE_METHOD[level](line);
}

/**
 * Minimal structured logger with level filtering and automatic secret redaction.
 * Never log request bodies: in a healthcare system they may contain patient data.
 */
export const logger = {
  debug: (message: string, meta?: LogMeta) => write("debug", message, meta),
  info: (message: string, meta?: LogMeta) => write("info", message, meta),
  warn: (message: string, meta?: LogMeta) => write("warn", message, meta),
  error: (message: string, meta?: LogMeta) => write("error", message, meta),
};
