import type { Request, RequestHandler } from "express";
import type { z } from "zod";

import { AppError } from "../utils/app-error.js";

/** Zod schemas for the three parts of a request. Omit a part to leave it unvalidated. */
export interface RequestSchemas {
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
}

type Parsed<S> = S extends z.ZodType ? z.output<S> : undefined;

/** The parsed (coerced, defaulted, transformed) request input, typed from the schemas. */
export interface ValidatedInput<S extends RequestSchemas> {
  params: Parsed<S["params"]>;
  query: Parsed<S["query"]>;
  body: Parsed<S["body"]>;
}

export type RequestLocation = "params" | "query" | "body";

/** One entry in `error.details.issues` of a 422 response. */
export interface ValidationIssue {
  location: RequestLocation;
  /** Dot path of the offending field, e.g. "email" or "address.postcode". Empty for the whole object. */
  field: string;
  message: string;
  code: string;
}

interface StoredValidation {
  schemas: RequestSchemas;
  data: unknown;
}

export function toValidationIssues(location: RequestLocation, error: z.ZodError): ValidationIssue[] {
  return error.issues.flatMap((issue): ValidationIssue[] => {
    // One readable issue per unknown key, instead of one issue listing them all.
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({
        location,
        field: [...issue.path, key].join("."),
        message: "Unknown field",
        code: issue.code,
      }));
    }
    return [{ location, field: issue.path.map(String).join("."), message: issue.message, code: issue.code }];
  });
}

/**
 * Validates params, query and body against Zod schemas, collecting every problem
 * before responding, so the client can fix all of them in one round trip.
 *
 * On success the parsed values (with coercions and defaults applied) are stored on
 * the request; read them with `getValidated(req, schemas)`. Express 5 makes
 * `req.query` read-only, which is why we don't overwrite it.
 *
 * Failure: 422 VALIDATION_ERROR with `details.issues: ValidationIssue[]`.
 * Error messages describe the rule that failed, never echo the submitted value.
 */
export function validateRequest<S extends RequestSchemas>(schemas: S): RequestHandler {
  return (req, _res, next) => {
    const issues: ValidationIssue[] = [];

    const parse = (location: RequestLocation, schema: z.ZodType | undefined, input: unknown): unknown => {
      if (schema === undefined) return undefined;
      const result = schema.safeParse(input);
      if (result.success) return result.data;
      issues.push(...toValidationIssues(location, result.error));
      return undefined;
    };

    const data = {
      params: parse("params", schemas.params, req.params),
      query: parse("query", schemas.query, req.query),
      body: parse("body", schemas.body, req.body),
    };

    if (issues.length > 0) {
      throw AppError.validation("Request validation failed", { issues });
    }

    const stored: StoredValidation = { schemas, data };
    req.validated = stored;
    next();
  };
}

function isStoredValidation(value: unknown): value is StoredValidation {
  return typeof value === "object" && value !== null && "schemas" in value && "data" in value;
}

/**
 * Typed access to the values parsed by `validateRequest(schemas)`. Pass the SAME
 * schemas object used in the route; a mismatch means the route is wired wrongly
 * and is reported as a 500 rather than silently trusting unvalidated input.
 */
export function getValidated<S extends RequestSchemas>(req: Request, schemas: S): ValidatedInput<S> {
  const stored = req.validated;
  if (!isStoredValidation(stored) || stored.schemas !== schemas) {
    throw AppError.internal(new Error("getValidated() called without the matching validateRequest() middleware"));
  }
  // Safe: validateRequest produced `data` by parsing with exactly these schemas.
  return stored.data as ValidatedInput<S>;
}
