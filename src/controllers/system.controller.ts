import type { Request, Response } from "express";

import { config } from "../config/index.js";
import { API_PREFIX, API_VERSION } from "../constants/app.js";
import { systemService } from "../services/system.service.js";
import { sendSuccess } from "../utils/api-response.js";

/**
 * Controllers translate HTTP <-> service calls: read the request, call a service,
 * send a standard response. They hold no business logic of their own.
 *
 * Express 5 forwards rejected promises from async handlers to the error
 * middleware automatically, so no try/catch or wrapper is needed here.
 */

export async function getHealth(_req: Request, res: Response): Promise<void> {
  const health = await systemService.getHealth();
  sendSuccess(res, health, { message: "Service is healthy" });
}

export function getInfo(_req: Request, res: Response): void {
  sendSuccess(res, systemService.getInfo(), { message: "Application information" });
}

export function getRoot(_req: Request, res: Response): void {
  sendSuccess(
    res,
    {
      name: config.appName,
      apiVersion: API_VERSION,
      endpoints: {
        health: `${API_PREFIX}/health`,
        info: `${API_PREFIX}/info`,
      },
    },
    { message: `${config.appName} API is running` },
  );
}
