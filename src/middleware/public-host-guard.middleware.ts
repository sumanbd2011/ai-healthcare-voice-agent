import type { IncomingHttpHeaders } from "node:http";

import type { RequestHandler } from "express";

import { TWILIO_MEDIA_PATH, TWILIO_WEBHOOK_PATH } from "../constants/app.js";
import { ERROR_CODES } from "../constants/error-codes.js";
import type { AppConfig } from "../interfaces/app-config.interface.js";
import { AppError } from "../utils/app-error.js";
import { logger } from "../utils/logger.js";

/** The only HTTP paths a request from the public tunnel may reach (exact, case-sensitive). */
export const PUBLIC_HTTP_PATHS: ReadonlySet<string> = new Set([`${TWILIO_WEBHOOK_PATH}/voice`, `${TWILIO_WEBHOOK_PATH}/status`]);
/** The only WebSocket path a request from the public tunnel may open. */
export const PUBLIC_UPGRADE_PATHS: ReadonlySet<string> = new Set([TWILIO_MEDIA_PATH]);

/** Set by any proxy in front of us. Nothing on this machine adds them (the dashboard's Vite proxy does not). */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"] as const;

export interface PublicHostPolicy {
  /** On only in development/test with a non-loopback PUBLIC_BASE_URL (a tunnel such as ngrok). */
  readonly active: boolean;
  readonly publicHost: string;
  /** True for a request that did not come straight from this machine (see `createPublicHostPolicy`). */
  isPublic(headers: IncomingHttpHeaders): boolean;
}

function hostnameOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Development tunnel guard. While PUBLIC_BASE_URL points at a public host (ngrok), the whole dev
 * server would be on the internet: mock sign-in, docs, diagnostics, /dev/chat, the REST API. So a
 * request counts as PUBLIC, and may reach only Twilio's webhooks and Media Streams, unless it
 * came straight from this machine:
 * - its Host is loopback (localhost, 127.x, [::1]); the public host itself is never loopback;
 * - and it carries NO proxy header: ngrok with `--host-header=rewrite` sends Host: localhost
 *   but adds X-Forwarded-For.
 * A missing or malformed Host also counts as public (fail closed).
 *
 * Production: off. There PUBLIC_BASE_URL is the real API host, behind real auth.
 */
export function createPublicHostPolicy(appConfig: AppConfig): PublicHostPolicy {
  const { publicBaseUrl } = appConfig.telephony;
  const publicHost = publicBaseUrl === "" ? "" : new URL(publicBaseUrl).hostname.toLowerCase();
  const active = !appConfig.isProduction && publicHost !== "" && !isLoopbackHostname(publicHost);

  return {
    active,
    publicHost,
    isPublic(headers) {
      if (!active) return false;
      if (FORWARDING_HEADERS.some((name) => headers[name] !== undefined)) return true;
      const host = headers.host === undefined ? null : hostnameOf(headers.host);
      return host === null || !isLoopbackHostname(host);
    },
  };
}

/**
 * Answers every public request outside `PUBLIC_HTTP_PATHS` with the ordinary 404, so the tunnel
 * reveals nothing (not even that the path exists). Registered before CORS: no preflight answers either.
 */
export function createPublicHostGuard(policy: PublicHostPolicy): RequestHandler {
  return (req, _res, next) => {
    if (!policy.isPublic(req.headers) || PUBLIC_HTTP_PATHS.has(req.path)) {
      next();
      return;
    }
    // req.path has no query string (it could hold PHI).
    logger.warn("Blocked a request from the public tunnel", { method: req.method, path: req.path });
    next(AppError.notFound(`Route ${req.method} ${req.path} not found`, ERROR_CODES.ROUTE_NOT_FOUND));
  };
}
