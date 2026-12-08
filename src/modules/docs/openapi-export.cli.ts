/**
 * npm run openapi:export
 *
 * Writes openapi.json at the repository root. The dashboard generates its typed API client
 * from that file (openapi-typescript), and a test fails if it is out of date.
 */
import { writeFileSync } from "node:fs";

// The document is built from a fixed configuration, so a developer's .env must not even be read
// (a half-filled one would stop the export). Set before the app modules load the configuration;
// the literal, because importing src/config would read .env (= IGNORE_DOTENV_VARIABLE there).
process.env["VOICE_SERVICE_IGNORE_DOTENV"] = "true";
const { OPENAPI_FILE_PATH, renderOpenApiDocument } = await import("./openapi.export.js");

writeFileSync(OPENAPI_FILE_PATH, renderOpenApiDocument(), "utf8");
console.log(`Wrote ${OPENAPI_FILE_PATH}`);
