/**
 * npm run openapi:export
 *
 * Writes openapi.json at the repository root. The dashboard generates its typed API client
 * from that file (openapi-typescript), and a test fails if it is out of date.
 */
import { writeFileSync } from "node:fs";

import { OPENAPI_FILE_PATH, renderOpenApiDocument } from "./openapi.export.js";

writeFileSync(OPENAPI_FILE_PATH, renderOpenApiDocument(), "utf8");
console.log(`Wrote ${OPENAPI_FILE_PATH}`);
