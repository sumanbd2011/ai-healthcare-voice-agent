import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

process.env["LOG_LEVEL"] = "error";
const { createApp } = await import("../../src/app.js");
const { loadConfig } = await import("../../src/config/index.js");
const { API_PREFIX } = await import("../../src/constants/app.js");
const { buildOpenApiDocument } = await import("../../src/modules/docs/openapi.document.js");
const { OPENAPI_FILE_PATH, renderOpenApiDocument } = await import("../../src/modules/docs/openapi.export.js");

const devConfig = loadConfig({ NODE_ENV: "development", LOG_LEVEL: "error" });

/** The parts of Express 5's (internal) router layers that the walk needs. */
interface RouterLayer {
  rawPath?: string;
  route?: { path: string; methods: Record<string, boolean | undefined> };
  handle?: { stack?: RouterLayer[] };
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;
/** Mounted only outside production and intentionally not part of the public contract. */
const DEV_ONLY_PREFIXES = [`${API_PREFIX}/docs`, `${API_PREFIX}/diagnostics`];

/** "/api/v1//health/" → "/api/v1/health"; ":id" → "{id}". */
function normalize(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
  return collapsed.replace(/:(\w+)/g, "{$1}");
}

/** Every "METHOD /path" the app really serves under /api/v1 (method-not-allowed catch-alls excluded). */
function servedOperations(): Set<string> {
  const app = createApp(devConfig, undefined) as unknown as { router: { stack: RouterLayer[] } };
  const operations = new Set<string>();
  const walk = (stack: readonly RouterLayer[], prefix: string): void => {
    for (const layer of stack) {
      if (layer.route !== undefined) {
        const path = normalize(prefix + layer.route.path);
        if (!path.startsWith(`${API_PREFIX}/`) || DEV_ONLY_PREFIXES.some((dev) => path.startsWith(dev))) continue;
        for (const method of HTTP_METHODS) {
          if (layer.route.methods[method] === true) operations.add(`${method.toUpperCase()} ${path.slice(API_PREFIX.length)}`);
        }
      } else if (layer.handle?.stack !== undefined) {
        walk(layer.handle.stack, prefix + (layer.rawPath ?? ""));
      }
    }
  };
  walk(app.router.stack, "");
  return operations;
}

function documentedOperations(): Set<string> {
  const document = buildOpenApiDocument(devConfig) as { paths: Record<string, Record<string, unknown>> };
  const operations = new Set<string>();
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of HTTP_METHODS) {
      if (item[method] !== undefined) operations.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return operations;
}

describe("OpenAPI contract", () => {
  it("documents exactly the routes the app serves (no undocumented route, no phantom path)", () => {
    const served = servedOperations();
    const documented = documentedOperations();
    assert.ok(served.size > 30, `the route walk found only ${served.size} operations`);
    assert.ok(served.has("GET /dashboard/summary") && served.has("GET /me") && served.has("GET /health/ready"));
    assert.deepEqual([...served].filter((operation) => !documented.has(operation)).sort(), [], "served but not documented");
    assert.deepEqual([...documented].filter((operation) => !served.has(operation)).sort(), [], "documented but not served");
  });

  it("the committed openapi.json is up to date (run npm run openapi:export)", () => {
    const committed = readFileSync(OPENAPI_FILE_PATH, "utf8").replace(/\r\n/g, "\n");
    assert.equal(committed, renderOpenApiDocument(), "openapi.json is stale: run `npm run openapi:export` and commit it");
  });

  it("the export does not depend on the caller's environment", () => {
    const before = renderOpenApiDocument();
    const saved = process.env["APP_NAME"];
    process.env["APP_NAME"] = "Something Else";
    try {
      assert.equal(renderOpenApiDocument(), before);
    } finally {
      if (saved === undefined) delete process.env["APP_NAME"];
      else process.env["APP_NAME"] = saved;
    }
  });

  it("every paginated list follows the same rules: page + pageSize (1..max), sortOrder asc|desc, a Pagination block", () => {
    interface Parameter {
      name: string;
      in: string;
      required: boolean;
      schema: { minimum?: number; maximum?: number; default?: unknown; enum?: unknown[] };
    }
    interface Operation {
      parameters?: Parameter[];
      responses: Record<string, unknown>;
    }
    const document = buildOpenApiDocument(devConfig) as { paths: Record<string, Record<string, Operation>> };
    const lists = Object.entries(document.paths).flatMap(([path, item]) =>
      item.get !== undefined && JSON.stringify(item.get.responses["200"]).includes("#/components/schemas/Pagination")
        ? [{ path, operation: item.get }]
        : [],
    );
    assert.deepEqual(
      lists.map((list) => list.path).sort(),
      ["/appointments", "/calls", "/chat/rooms", "/doctors", "/patients", "/patients/{id}/access-log"],
    );
    for (const { path, operation } of lists) {
      const parameter = (name: string) => operation.parameters?.find((candidate) => candidate.name === name && candidate.in === "query");
      const page = parameter("page");
      const pageSize = parameter("pageSize");
      assert.ok(page !== undefined && pageSize !== undefined, `${path}: page and pageSize`);
      assert.deepEqual([page.required, page.schema.minimum, page.schema.default], [false, 1, 1], `${path}: page`);
      assert.equal(pageSize.required, false, `${path}: pageSize is optional`);
      assert.equal(pageSize.schema.minimum, 1, `${path}: pageSize minimum`);
      assert.ok(typeof pageSize.schema.maximum === "number" && pageSize.schema.maximum <= 100, `${path}: pageSize has a maximum <= 100`);
      const sortOrder = parameter("sortOrder");
      if (sortOrder !== undefined) assert.deepEqual(sortOrder.schema.enum, ["asc", "desc"], `${path}: sortOrder`);
      assert.equal(parameter("order") ?? parameter("sort") ?? parameter("limit") ?? parameter("offset"), undefined, `${path}: no other paging names`);
    }
  });

  it("every $ref points at an existing component", () => {
    const document = JSON.parse(renderOpenApiDocument()) as { components: Record<string, Record<string, unknown>> };
    const refs = [...renderOpenApiDocument().matchAll(/"\$ref": "#\/components\/(\w+)\/(\w+)"/g)];
    assert.ok(refs.length > 50);
    for (const [, kind = "", name = ""] of refs) {
      assert.ok(document.components[kind]?.[name] !== undefined, `#/components/${kind}/${name}`);
    }
  });
});
