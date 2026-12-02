import type { Response } from "express";

import { HTTP_STATUS, type HttpStatusCode } from "../constants/http-status.js";
import type {
  ApiErrorBody,
  ApiErrorResponse,
  ApiPaginatedResponse,
  ApiSuccessResponse,
  PaginationMeta,
} from "../types/api-response.types.js";

export const DEFAULT_SUCCESS_MESSAGE = "Request successful";

/** `T` is inferred from `data`, so the envelope is typed for each endpoint automatically. */
export function buildSuccessResponse<T>(
  data: T,
  message: string = DEFAULT_SUCCESS_MESSAGE,
): ApiSuccessResponse<T> {
  return {
    success: true,
    message,
    data,
    timestamp: new Date().toISOString(),
  };
}

export function buildErrorResponse(message: string, error: ApiErrorBody): ApiErrorResponse {
  return {
    success: false,
    message,
    error,
    timestamp: new Date().toISOString(),
  };
}

interface SendSuccessOptions {
  message?: string;
  statusCode?: HttpStatusCode;
}

/** Sends a standard success envelope. Controllers should use this rather than `res.json` directly. */
export function sendSuccess<T>(
  res: Response,
  data: T,
  { message, statusCode = HTTP_STATUS.OK }: SendSuccessOptions = {},
): Response<ApiSuccessResponse<T>> {
  return res.status(statusCode).json(buildSuccessResponse(data, message));
}

/** Sends one page of a collection plus pagination metadata. */
export function sendPaginated<T>(
  res: Response,
  items: T[],
  pagination: PaginationMeta,
  message: string = DEFAULT_SUCCESS_MESSAGE,
): Response<ApiPaginatedResponse<T>> {
  const body: ApiPaginatedResponse<T> = { ...buildSuccessResponse(items, message), pagination };
  return res.status(HTTP_STATUS.OK).json(body);
}

/** 204 No Content: success with no response body (used by DELETE). */
export function sendNoContent(res: Response): void {
  res.status(HTTP_STATUS.NO_CONTENT).end();
}
