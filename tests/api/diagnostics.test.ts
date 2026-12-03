import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import type { Express } from "express";

import type { ApiErrorResponse, ApiSuccessResponse } from "../../src/types/api-response.types.js";
import { PRODUCTION_DB_ENV } from "../helpers/production-env.js";

// Keep request logs out of the test output. Must be set before the config module loads,
// which is why the app is imported dynamically below.
process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");

async function startServer(app: Express): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/api/v1` });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function getJson<T>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url);
  return { status: response.status, body: (await response.json()) as T };
}

describe("Diagnostics API (development)", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    ({ server, baseUrl } = await startServer(createApp(loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error" }))));
  });
  after(() => stopServer(server));

  it("GET /diagnostics/event-loop returns the execution order", async () => {
    const { status, body } = await getJson<ApiSuccessResponse<{ executionOrder: { label: string }[] }>>(
      `${baseUrl}/diagnostics/event-loop?blockMs=20`,
    );
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.data.executionOrder.at(-1)?.label, "setTimeout(0) callback");
  });

  // Real timing smoke test over HTTP with the default 300/200/100 ms delays: the ideal
  // speedup is 2.0, so "> 1.3" leaves ~160 ms of slack for a busy machine.
  it("(real timing smoke) GET /diagnostics/processing shows parallel faster than sequential", async () => {
    const { status, body } = await getJson<
      ApiSuccessResponse<{ sequential: { totalDurationMs: number }; parallel: { totalDurationMs: number }; speedup: number }>
    >(`${baseUrl}/diagnostics/processing`);
    assert.equal(status, 200);
    assert.ok(body.data.parallel.totalDurationMs < body.data.sequential.totalDurationMs);
    assert.ok(body.data.speedup > 1.3);
  });

  it("GET /diagnostics/concurrency respects the limit and keeps the failed task", async () => {
    const { status, body } = await getJson<
      ApiSuccessResponse<{ limited: { peakConcurrency: number; rejectedCount: number; outcomes: unknown[] } }>
    >(`${baseUrl}/diagnostics/concurrency?limit=2&tasks=6`);
    assert.equal(status, 200);
    assert.equal(body.data.limited.peakConcurrency, 2);
    assert.equal(body.data.limited.outcomes.length, 6);
    assert.equal(body.data.limited.rejectedCount, 1);
  });

  it("GET /diagnostics/voice-pipeline runs one strategy with an injected failure", async () => {
    const { status, body } = await getJson<
      ApiSuccessResponse<{ comparison: { strategy: string; status: string }[]; dependencies: Record<string, string[]> }>
    >(`${baseUrl}/diagnostics/voice-pipeline?strategy=streaming&fail=patientContext`);
    assert.equal(status, 200);
    assert.deepEqual(body.data.comparison.map((c) => [c.strategy, c.status]), [["streaming", "degraded"]]);
    assert.deepEqual(body.data.dependencies["llm"], ["stt", "patientContext"]);
  });

  it("rejects invalid query parameters with 422 VALIDATION_ERROR", async () => {
    for (const query of ["concurrency?limit=0", "concurrency?limit=abc", "voice-pipeline?strategy=magic", "event-loop?blockMs=5000"]) {
      const { status, body } = await getJson<ApiErrorResponse>(`${baseUrl}/diagnostics/${query}`);
      assert.equal(status, 422, query);
      assert.equal(body.error.code, "VALIDATION_ERROR", query);
    }
  });
});

describe("Diagnostics API (production)", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const productionConfig = loadConfig({
      NODE_ENV: "production",
      CORS_ORIGIN: "https://app.example.com",
      LOG_LEVEL: "error",
      ...PRODUCTION_DB_ENV,
    });
    ({ server, baseUrl } = await startServer(createApp(productionConfig)));
  });
  after(() => stopServer(server));

  it("does not expose any diagnostics endpoint", async () => {
    for (const path of ["event-loop", "processing", "concurrency", "voice-pipeline"]) {
      const { status, body } = await getJson<ApiErrorResponse>(`${baseUrl}/diagnostics/${path}`);
      assert.equal(status, 404, path);
      assert.equal(body.error.code, "ROUTE_NOT_FOUND", path);
    }
  });

  it("still serves the health endpoint", async () => {
    const { status } = await getJson<ApiSuccessResponse<unknown>>(`${baseUrl}/health`);
    assert.equal(status, 200);
  });
});
