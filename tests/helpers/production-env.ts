/**
 * Production requires DATA_PROVIDER=sqlserver and complete DB_* settings (Week 2 Day 1).
 * Unit tests that only need "a valid production config" spread this in. The values are
 * placeholders: `sql.invalid` can never resolve, and nothing in the unit suite opens a
 * database connection (creating the Kysely instance connects lazily, on the first query).
 */
export const PRODUCTION_DB_ENV = Object.freeze({
  DATA_PROVIDER: "sqlserver",
  DB_HOST: "sql.invalid",
  DB_NAME: "VoiceAgent",
  DB_USER: "voice_agent_app",
  DB_PASSWORD: "placeholder-password-not-a-secret",
});

/** The smallest valid production environment. */
export const PRODUCTION_ENV = Object.freeze({
  NODE_ENV: "production",
  CORS_ORIGIN: "https://app.example.com",
  ...PRODUCTION_DB_ENV,
});
