import type { Environment, LogLevel } from "../constants/app.js";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
}

export interface CorsConfig {
  readonly origins: readonly string[];
}

/** Fully validated application configuration. Built once at startup and frozen. */
export interface AppConfig {
  readonly appName: string;
  readonly env: Environment;
  readonly isProduction: boolean;
  readonly isDevelopment: boolean;
  readonly logLevel: LogLevel;
  readonly server: ServerConfig;
  readonly cors: CorsConfig;
}
