import type { Response } from "express";

import { HTTP_STATUS, type HttpStatusCode } from "../constants/http-status.js";
import type {
  ApiErrorBody,
  ApiErrorResponse,
  ApiSuccessResponse,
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
