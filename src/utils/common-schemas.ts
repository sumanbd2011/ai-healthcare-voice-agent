import { z } from "zod";

/**
 * Route parameter `:id` that must be a UUID/GUID. Rejecting bad IDs early avoids pointless lookups.
 * `z.guid()` (any 8-4-4-4-12 hex) rather than the strict `z.uuid()`: SQL Server's
 * NEWSEQUENTIALID() values are valid GUIDs without an RFC version digit (e.g. "...-EF11-...").
 */
export const uuidParamsSchema = z.object({
  id: z.guid({ message: "id must be a valid UUID" }).describe("Resource identifier (GUID/UUID)"),
});

export const SORT_ORDERS = ["asc", "desc"] as const;

export type SortOrder = (typeof SORT_ORDERS)[number];

/**
 * Standard page/pageSize query parameters. Query strings are always text,
 * so `z.coerce.number()` converts "2" → 2 before checking the rules.
 */
export function paginationQueryShape({ defaultPageSize, maxPageSize }: { defaultPageSize: number; maxPageSize: number }) {
  return {
    page: z.coerce.number().int().min(1).max(10_000).default(1).describe("1-based page number"),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(maxPageSize)
      .default(defaultPageSize)
      .describe(`Items per page (maximum ${maxPageSize})`),
  };
}

/** Free-text search: trimmed, length-limited; an empty value means "no search". */
export const searchQuerySchema = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((value) => (value === "" ? undefined : value))
  .describe("Case-insensitive text search");
