/**
 * Preloaded (`--import`) by `npm test` and `npm run test:integration`, in every test process, before
 * any test file: the app's config never reads the developer's .env during tests, so the tests pass
 * or fail the same way on every machine (a half-filled TWILIO_* block in .env once made 7 files fail
 * at import). Unit tests build their own configuration with loadConfig({...}); integration tests take
 * ONLY the database settings from .env (tests/helpers/integration.ts).
 *
 * The name is spelled out instead of imported: importing src/config would load .env right away.
 * tests/utils/hermetic-env.test.ts checks it equals IGNORE_DOTENV_VARIABLE.
 */
process.env.VOICE_SERVICE_IGNORE_DOTENV = "true";
