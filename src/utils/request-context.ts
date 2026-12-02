import { AsyncLocalStorage } from "node:async_hooks";

export interface RequestContext {
  /** Correlation ID: shared by every log line and the response header for one request. */
  requestId: string;
  /** performance.now() when the request entered the app. */
  startedAt: number;
}

/**
 * AsyncLocalStorage keeps a value available across every `await` that belongs to the
 * same request, like a "request-scoped global". The logger reads the request ID from
 * here, so services never need to pass `req` around just for logging.
 */
const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current request's context, or undefined outside a request (startup, examples, tests). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
