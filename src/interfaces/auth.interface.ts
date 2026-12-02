import type { Request } from "express";

/** Roles in the healthcare domain. One user may hold several. */
export const ROLES = ["patient", "doctor", "admin"] as const;

export type Role = (typeof ROLES)[number];

/** Who is making the request, once authentication has succeeded. */
export interface AuthenticatedUser {
  /** Stable user identifier (a JWT `sub` claim in the future). */
  id: string;
  roles: readonly Role[];
  /** How the identity was established. "mock" must never appear in production. */
  method: "mock" | "jwt";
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
  authenticate(req: Request): Promise<AuthenticatedUser | null>;
}
