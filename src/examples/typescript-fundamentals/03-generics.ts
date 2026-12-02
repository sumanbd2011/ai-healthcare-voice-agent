/**
 * Topic: generics — writing code once that works with many types, safely.
 */

import type { Entity } from "../../interfaces/repository.interface.js";
import { InMemoryRepository } from "../../repositories/in-memory.repository.js";
import { buildSuccessResponse } from "../../utils/api-response.js";

// A generic function: T is a placeholder filled in by the caller (often inferred).
function firstOrUndefined<T>(items: readonly T[]): T | undefined {
  return items[0];
}

// A constraint: T must have at least an `id` property.
function indexById<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

// A generic interface.
interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

function paginate<T>(all: readonly T[], page: number, pageSize: number): Paginated<T> {
  const start = (page - 1) * pageSize;
  return { items: all.slice(start, start + pageSize), page, pageSize, total: all.length };
}

interface Appointment extends Entity {
  patientName: string;
  startsAt: string;
  reason?: string;
}

export async function runGenericsExample(): Promise<void> {
  const first = firstOrUndefined([10, 20, 30]); // T inferred as number
  console.log("First number:", first);

  const byId = indexById([{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }]);
  console.log("Lookup 'b':", byId.get("b")?.label);

  console.log("Page 2:", paginate(["a", "b", "c", "d", "e"], 2, 2));

  // The project's generic repository: one class, any entity type.
  const appointments = new InMemoryRepository<Appointment>();
  const created = await appointments.create({ patientName: "Demo Patient", startsAt: "2026-01-02T10:00:00Z" });
  // appointments.create({ patientName: "x" }); // Error: property 'startsAt' is missing

  // The project's generic response builder: `data` keeps the Appointment type.
  const response = buildSuccessResponse(created, "Appointment created");
  console.log("Typed response data:", response.data.patientName, response.data.id.length > 0);
}
