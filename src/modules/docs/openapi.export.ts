import { fileURLToPath } from "node:url";

import { loadConfig } from "../../config/index.js";
import { buildOpenApiDocument } from "./openapi.document.js";

/** The committed contract file, at the repository root (same depth from src/ and dist/). */
export const OPENAPI_FILE_PATH = fileURLToPath(new URL("../../../openapi.json", import.meta.url));

/**
 * The exported document is built from a FIXED configuration, not from the caller's .env,
 * so the file only changes when the API changes (and the stale-file test stays reliable).
 */
export function renderOpenApiDocument(): string {
  const exportConfig = loadConfig({ NODE_ENV: "development", AUTH_MODE: "mock", DATA_PROVIDER: "memory" });
  return `${JSON.stringify(buildOpenApiDocument(exportConfig), null, 2)}\n`;
}
