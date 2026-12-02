import type { PaginationMeta } from "../types/api-response.types.js";

/** What a repository returns for a paged query: one page of items plus the overall count. */
export interface PageResult<T> {
  items: T[];
  totalRecords: number;
}

export interface PageRequest {
  page: number;
  pageSize: number;
}

/** Index of the first item on `page` (pages are 1-based). */
export function pageOffset({ page, pageSize }: PageRequest): number {
  return (page - 1) * pageSize;
}

/** Slices an in-memory array. A SQL repository would use OFFSET/FETCH instead. */
export function paginateArray<T>(items: readonly T[], request: PageRequest): PageResult<T> {
  const start = pageOffset(request);
  return { items: items.slice(start, start + request.pageSize), totalRecords: items.length };
}

export function buildPaginationMeta(totalRecords: number, { page, pageSize }: PageRequest): PaginationMeta {
  const totalPages = Math.ceil(totalRecords / pageSize);
  return {
    currentPage: page,
    pageSize,
    totalRecords,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1 && totalPages > 0,
  };
}
