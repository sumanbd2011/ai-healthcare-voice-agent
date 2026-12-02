import type { AppConfig } from "../../interfaces/app-config.interface.js";
import { readHeader, ROLES, type AuthenticatedUser, type AuthProvider, type AuthRequest, type Role } from "../../interfaces/auth.interface.js";
import { AppError } from "../../utils/app-error.js";

export const DEV_USER_ID_HEADER = "X-Dev-User-Id";
export const DEV_USER_ROLES_HEADER = "X-Dev-User-Roles";

const SAFE_USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isRole(value: string): value is Role {
  return ROLES.some((role) => role === value);
}

/**
 * ⚠️ DEVELOPMENT-ONLY mock authentication. ⚠️
 *
 * Trusts two plain headers: anyone can claim to be anyone. It exists only so
 * role-based access control can be exercised before a real identity provider
 * (JWT) is integrated. It refuses to be constructed in production, and config
 * validation rejects AUTH_MODE=mock in production as a second safeguard.
 *
 *   X-Dev-User-Id: dev-admin-1
 *   X-Dev-User-Roles: admin            (comma-separated: patient, doctor, admin)
 */
export class MockAuthProvider implements AuthProvider {
  readonly name = "mock (development only)";

  constructor(appConfig: AppConfig) {
    if (appConfig.isProduction) {
      throw new Error("MockAuthProvider must never be used in production");
    }
  }

  async authenticate(request: AuthRequest): Promise<AuthenticatedUser | null> {
    const userId = readHeader(request, DEV_USER_ID_HEADER);
    const rolesHeader = readHeader(request, DEV_USER_ROLES_HEADER);
    if (userId === undefined && rolesHeader === undefined) return null;

    if (userId === undefined || !SAFE_USER_ID.test(userId)) {
      throw AppError.unauthorized(`${DEV_USER_ID_HEADER} must be 1-64 letters, digits, "_" or "-"`);
    }

    const roles = (rolesHeader ?? "")
      .split(",")
      .map((role) => role.trim())
      .filter((role) => role.length > 0);
    if (roles.length === 0 || !roles.every(isRole)) {
      throw AppError.unauthorized(`${DEV_USER_ROLES_HEADER} must list one or more of: ${ROLES.join(", ")}`);
    }

    return { id: userId, roles: [...new Set(roles)], method: "mock" };
  }
}

/**
 * Fail-closed provider: identifies nobody, so every protected route returns 401.
 * The production default until JWT authentication is implemented.
 */
export class DisabledAuthProvider implements AuthProvider {
  readonly name = "disabled";

  async authenticate(): Promise<AuthenticatedUser | null> {
    return null;
  }
}

export function createAuthProvider(appConfig: AppConfig): AuthProvider {
  switch (appConfig.auth.mode) {
    case "mock":
      return new MockAuthProvider(appConfig);
    case "disabled":
      return new DisabledAuthProvider();
  }
}
