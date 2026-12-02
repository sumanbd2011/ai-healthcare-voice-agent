import type { ErrorCode } from "../constants/error-codes.js";

/** Extra, client-safe context about an error (e.g. which fields failed validation). */
export type ErrorDetails = Record<string, unknown>;

export interface ApiErrorBody {
  code: ErrorCode;
  details?: ErrorDetails;
  /** Only populated outside production. */
  stack?: string;
}

/** Generic success envelope: `T` is the shape of `data` for a given endpoint. */
export interface ApiSuccessResponse<T> {
  success: true;
  message: string;
  data: T;
  timestamp: string;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  error: ApiErrorBody;
  timestamp: string;
}

/**
 * Discriminated union: checking `response.success` narrows the type,
 * so `data` is only accessible on success and `error` only on failure.
 */
export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;
