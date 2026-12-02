import { setTimeout as delay } from "node:timers/promises";

import type { Request, Response } from "express";

import { PIPELINE_STRATEGIES, VOICE_STAGES } from "../../services/voice-pipeline.service.js";
import { sendSuccess } from "../../utils/api-response.js";
import { AppError } from "../../utils/app-error.js";
import { logger } from "../../utils/logger.js";
import { parseEnumQuery, parseIntegerQuery } from "../../utils/query-params.js";
import { createClientDisconnectSignal } from "../../utils/request-abort.js";
import {
  getConcurrencyDiagnostics,
  getEventLoopDiagnostics,
  getProcessingDiagnostics,
  getVoicePipelineDiagnostics,
} from "./diagnostics.service.js";

// ---------------------------------------------------------------------------
// Error-handling demos (Day 2)
// ---------------------------------------------------------------------------

/** Expected failure: the client sees this exact message and a 400 status. */
export function throwOperationalError(_req: Request, _res: Response): never {
  throw AppError.badRequest("This is a demonstration of an operational error", {
    hint: "Operational errors are expected failures whose message is safe to show clients",
  });
}

/** Unexpected bug: the client sees a generic 500 message; the real one is only logged. */
export function throwUnexpectedError(_req: Request, _res: Response): never {
  throw new Error("Simulated unexpected failure (internal detail that must not reach clients)");
}

/** Rejected promise: Express 5 routes this to the error middleware without any wrapper. */
export async function throwAsyncError(_req: Request, _res: Response): Promise<never> {
  await delay(10);
  throw new Error("Simulated failure after an await");
}

// ---------------------------------------------------------------------------
// Async processing demos (Day 3)
// ---------------------------------------------------------------------------

/** GET /diagnostics/event-loop?blockMs=50 */
export async function getEventLoop(req: Request, res: Response): Promise<void> {
  const blockMs = parseIntegerQuery(req.query["blockMs"], "blockMs", { min: 0, max: 200, defaultValue: 50 });
  sendSuccess(res, await getEventLoopDiagnostics(blockMs), { message: "Event loop execution order" });
}

/** GET /diagnostics/processing */
export async function getProcessing(_req: Request, res: Response): Promise<void> {
  sendSuccess(res, await getProcessingDiagnostics(), { message: "Sequential vs parallel processing" });
}

/** GET /diagnostics/concurrency?limit=3&tasks=8 */
export async function getConcurrency(req: Request, res: Response): Promise<void> {
  const limit = parseIntegerQuery(req.query["limit"], "limit", { min: 1, max: 10, defaultValue: 3 });
  const taskCount = parseIntegerQuery(req.query["tasks"], "tasks", { min: 1, max: 20, defaultValue: 8 });
  sendSuccess(res, await getConcurrencyDiagnostics(limit, taskCount), { message: "Concurrency limiting" });
}

/** GET /diagnostics/voice-pipeline?strategy=streaming&fail=llm&llmTimeoutMs=2000 */
export async function getVoicePipeline(req: Request, res: Response): Promise<void> {
  const strategy = parseEnumQuery(req.query["strategy"], "strategy", PIPELINE_STRATEGIES);
  const failStage = parseEnumQuery(req.query["fail"], "fail", VOICE_STAGES);
  const llmTimeoutMs = parseIntegerQuery(req.query["llmTimeoutMs"], "llmTimeoutMs", {
    min: 50,
    max: 10_000,
    defaultValue: 2_000,
  });

  // If the client disconnects mid-simulation, stop the work instead of finishing it for nobody.
  const signal = createClientDisconnectSignal(res);
  const result = await getVoicePipelineDiagnostics({ strategy, failStage, llmTimeoutMs, signal });
  if (signal.aborted) {
    logger.info("Voice pipeline simulation cancelled: client disconnected", {
      cancelledStrategies: result.comparison.filter((c) => c.status === "cancelled").map((c) => c.strategy),
    });
    return;
  }

  sendSuccess(res, result, { message: "Voice pipeline simulation" });
}
