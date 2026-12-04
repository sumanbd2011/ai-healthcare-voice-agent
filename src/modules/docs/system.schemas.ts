import { z } from "zod";

import { ENVIRONMENTS } from "../../constants/app.js";
import type { AppInfo, HealthStatus, LivenessStatus, ReadinessStatus } from "../../interfaces/system.interface.js";

/**
 * Documentation-only Zod schemas for the system payloads (/health, /info, /health/live, /health/ready).
 * Those handlers build plain objects typed by `system.interface.ts`; the checks at the bottom fail
 * the BUILD if a schema and its interface ever disagree, so the docs cannot drift.
 */

export const healthStatusSchema = z
  .object({
    name: z.string(),
    environment: z.enum(ENVIRONMENTS),
    status: z.enum(["ok", "degraded", "down"]),
    uptimeSeconds: z.number(),
    timestamp: z.string(),
  })
  .meta({ id: "HealthStatus" });

export const appInfoSchema = z
  .object({
    name: z.string(),
    apiVersion: z.string(),
    runtime: z.object({ name: z.literal("node"), version: z.string() }),
    environment: z.enum(ENVIRONMENTS),
  })
  .meta({ id: "AppInfo" });

export const livenessStatusSchema = z
  .object({
    status: z.literal("alive"),
    uptimeSeconds: z.number(),
  })
  .meta({ id: "LivenessStatus" });

export const readinessStatusSchema = z
  .object({
    status: z.enum(["ready", "not_ready"]),
    checks: z.record(
      z.string(),
      z.object({
        status: z.enum(["up", "down"]),
        latencyMs: z.number(),
        reason: z.string().optional().describe("Failure code (e.g. TIMEOUT). Omitted in production."),
      }),
    ),
  })
  .meta({ id: "ReadinessStatus" });

/** true only when A and B are mutually assignable. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

true satisfies Same<z.output<typeof healthStatusSchema>, HealthStatus>;
true satisfies Same<z.output<typeof appInfoSchema>, AppInfo>;
true satisfies Same<z.output<typeof livenessStatusSchema>, LivenessStatus>;
true satisfies Same<z.output<typeof readinessStatusSchema>, ReadinessStatus>;
