import type { ErrorCode } from "../constants/error-codes.js";

/** Extra, client-safe context about an error (e.g. which fields failed validation). */
export type ErrorDetails = Record<string, unknown>;

export interface ApiErrorBody {
  code: ErrorCode;
  details?: ErrorDetails;
  /** Correlation ID (also in the X-Request-Id header). Quote it when reporting a problem. */
  requestId?: string;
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

export interface PaginationMeta {
  currentPage: number;
  pageSize: number;
  totalRecords: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

/** Success envelope for collections: `data` is one page of items, `pagination` describes the rest. */
export interface ApiPaginatedResponse<T> extends ApiSuccessResponse<T[]> {
  pagination: PaginationMeta;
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
