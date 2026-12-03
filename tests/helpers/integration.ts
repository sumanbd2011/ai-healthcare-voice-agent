import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";

/** What the integration suite needs. Without these it SKIPS (a fresh clone has no database). */
const REQUIRED_VARIABLES = ["DB_HOST", "DB_USER", "DB_PASSWORD", "TEST_DB_NAME"] as const;

// Importing the config module loads .env into process.env (dotenv), so read it afterwards.
const { loadConfig } = await import("../../src/config/index.js");

const missing = REQUIRED_VARIABLES.filter((name) => (process.env[name] ?? "").trim() === "");

/** `false` when the test database is configured, otherwise the reason shown by `describe(..., { skip })`. */
export const integrationSkip: false | string =
  missing.length === 0 ? false : `integration tests skipped: set ${missing.join(", ")} in .env (see .env.example)`;

if (integrationSkip) console.log(`# ${integrationSkip}`);

/**
 * Environment for an integration test: the developer's .env, forced to NODE_ENV=test
 * (so the config reads TEST_DB_NAME, never DB_NAME) and DATA_PROVIDER=sqlserver.
 */
export function integrationEnv(overrides: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...process.env, NODE_ENV: "test", DATA_PROVIDER: "sqlserver", LOG_LEVEL: "error", ...overrides };
}

/** Validated config for the test database, with a second safety net against the development database. */
export function loadIntegrationConfig(overrides: Record<string, string> = {}) {
  const appConfig = loadConfig(integrationEnv(overrides));
  assert.equal(appConfig.database.provider, "sqlserver");
  const settings = appConfig.database.sqlServer;
  assert.notEqual(settings.database, process.env["DB_NAME"], "integration tests must never use DB_NAME");
  return { appConfig, settings };
}

/** The real password from .env, for "never appears anywhere" assertions. Never print it. */
export const realPassword = (): string => process.env["DB_PASSWORD"] ?? "";

/** A TCP port with nothing listening on it (bound, then released), for "database unreachable" tests. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
