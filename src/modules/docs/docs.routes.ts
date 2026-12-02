import { Router } from "express";
import swaggerUi from "swagger-ui-express";

import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { buildOpenApiDocument } from "./openapi.document.js";

/**
 * Development-only API documentation (app.ts does not mount this in production):
 *   GET {DOCS_PATH}/              → Swagger UI
 *   GET {DOCS_PATH}/openapi.json  → raw OpenAPI 3.1 document
 */
export function createDocsRouter(appConfig: AppConfig): Router {
  const router = Router();
  const document = buildOpenApiDocument(appConfig);

  router.get("/openapi.json", (_req, res) => {
    res.json(document);
  });
  router.use("/", swaggerUi.serve, swaggerUi.setup(document, { customSiteTitle: `${appConfig.appName} API docs` }));

  return router;
}
