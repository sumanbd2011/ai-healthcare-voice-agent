import type { IncomingHttpHeaders } from "node:http";

/**
 * Roles in the healthcare domain. One user may hold several.
 * staff = receptionist: manages patients and bookings, but is not an administrator.
 */
export const ROLES = ["patient", "doctor", "staff", "admin"] as const;

export type Role = (typeof ROLES)[number];

/** Who is making the request, once authentication has succeeded. */
export interface AuthenticatedUser {
  /** Stable user identifier (a JWT `sub` claim in the future). */
  id: string;
  roles: readonly Role[];
  /**
   * How the identity was established. "mock" must never appear in production. "system" = a
   * principal of the service itself (the voice agent acting on one call): never built from a
   * request, so no auth provider returns it and it never gets a realtime ticket.
   */
  method: "mock" | "jwt" | "system";
}

/**
 * Pluggable authentication strategy.
 *
 * - Returns `null` when the request carries no credentials (→ 401 if the route requires auth).
 * - Throws `AppError.unauthorized` when credentials are present but invalid.
 *
 * A future `JwtAuthProvider` will read `Authorization: Bearer <token>`, verify the
 * signature and expiry against the identity provider's keys, and map claims to roles.
 * Nothing else in the app needs to change when it is added.
 */
export interface AuthProvider {
  readonly name: string;
  authenticate(request: AuthRequest): Promise<AuthenticatedUser | null>;
}

/**
 * What a provider may look at: only the request headers. Both an Express `Request`
 * and the raw `IncomingMessage` of a WebSocket upgrade satisfy this, so HTTP routes
 * and WebSocket connections authenticate through exactly the same providers.
 */
export interface AuthRequest {
  readonly headers: IncomingHttpHeaders;
}

/** Case-insensitive header lookup (Node lowercases header names). */
export function readHeader(request: AuthRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}
