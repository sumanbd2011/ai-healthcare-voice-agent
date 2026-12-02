import type { Request, RequestHandler } from "express";

import { AppError } from "../utils/app-error.js";
import { logger } from "../utils/logger.js";

export interface RateLimitHit {
  /** Requests counted in the current window, including this one. */
  count: number;
  /** Epoch ms when the current window ends and the count resets. */
  resetAt: number;
}

/**
 * Where request counts live. In-memory works for a single instance. With several
 * instances behind a load balancer, implement this with Redis (INCR + PEXPIRE) so
 * all instances share one count per client.
 */
export interface RateLimitStore {
  hit(key: string, windowMs: number, now: number): Promise<RateLimitHit>;
}

/** Fixed-window counter: each key gets `windowMs` buckets; the count resets when a bucket ends. */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, RateLimitHit>();
  private nextSweepAt = 0;

  async hit(key: string, windowMs: number, now: number): Promise<RateLimitHit> {
    this.sweepExpired(now, windowMs);

    const current = this.windows.get(key);
    if (current === undefined || current.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + windowMs };
      this.windows.set(key, fresh);
      return { ...fresh };
    }
    current.count += 1;
    return { ...current };
  }

  get size(): number {
    return this.windows.size;
  }

  /** Lazily drops finished windows (at most once per window) so memory can't grow without bound. */
  private sweepExpired(now: number, windowMs: number): void {
    if (now < this.nextSweepAt) return;
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
    this.nextSweepAt = now + windowMs;
  }
}

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  store: RateLimitStore;
  /** Identifies the client. Default: IP address (correct only if `trust proxy` is configured). */
  keyGenerator?: (req: Request) => string;
  /** Requests that are never limited, e.g. health checks from the load balancer. */
  skip?: (req: Request) => boolean;
  now?: () => number;
}

/**
 * Limits each client to `maxRequests` per `windowMs`. Every response gets
 * RateLimit-Limit / RateLimit-Remaining / RateLimit-Reset headers; a rejected
 * request gets 429 with Retry-After.
 *
 * Mounted BEFORE body parsing, so an abusive client is rejected without the
 * server spending effort reading its body.
 */
export function createRateLimiter({
  windowMs,
  maxRequests,
  store,
  keyGenerator = (req) => req.ip ?? req.socket.remoteAddress ?? "unknown",
  skip,
  now = Date.now,
}: RateLimiterOptions): RequestHandler {
  return async (req, res, next) => {
    if (skip?.(req)) {
      next();
      return;
    }

    const currentTime = now();
    const key = keyGenerator(req);
    const { count, resetAt } = await store.hit(key, windowMs, currentTime);
    const secondsUntilReset = Math.max(1, Math.ceil((resetAt - currentTime) / 1000));

    res.setHeader("RateLimit-Limit", String(maxRequests));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, maxRequests - count)));
    res.setHeader("RateLimit-Reset", String(secondsUntilReset));

    if (count > maxRequests) {
      // Log once per window (when the limit is first exceeded), not on every rejected request.
      if (count === maxRequests + 1) {
        logger.warn("Rate limit exceeded", { client: key, maxRequests, windowMs });
      }
      throw AppError.tooManyRequests(secondsUntilReset);
    }
    next();
  };
}
