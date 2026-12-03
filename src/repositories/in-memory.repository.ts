import { randomUUID } from "node:crypto";

import type {
  CreateInput,
  Entity,
  Repository,
  UpdateInput,
} from "../interfaces/repository.interface.js";

/**
 * Generic in-memory implementation of `Repository<T>`.
 *
 * Useful for prototyping and tests before SQL Server is integrated. A future
 * `SqlServerRepository<T>` will implement the same interface, so code that
 * depends on `Repository<T>` will not need to change.
 *
 * Data is lost on restart, and it must never hold real patient data.
 */
export class InMemoryRepository<T extends Entity> implements Repository<T> {
  private readonly records = new Map<string, T>();

  async findById(id: string): Promise<T | undefined> {
    const record = this.records.get(id);
    return record === undefined ? undefined : structuredClone(record);
  }

  async findAll(): Promise<T[]> {
    return [...this.records.values()].map((record) => structuredClone(record));
  }

  async create(input: CreateInput<T>): Promise<T> {
    // TypeScript can't prove that Omit<T, "id"> plus an id is exactly T for a generic T,
    // so this one assertion is required.
    const record = { ...structuredClone(input), id: randomUUID() } as T;
    this.records.set(record.id, record);
    return structuredClone(record);
  }

  async update(id: string, changes: UpdateInput<T>): Promise<T | undefined> {
    const existing = this.records.get(id);
    if (existing === undefined) return undefined;

    const updated: T = { ...existing, ...structuredClone(changes), id };
    this.records.set(id, updated);
    return structuredClone(updated);
  }

  async delete(id: string): Promise<boolean> {
    return this.records.delete(id);
  }

  /** Live view of the stored records, for synchronous check-then-write in subclasses. Never hand these out: clone first. */
  protected snapshot(): IterableIterator<T> {
    return this.records.values();
  }
}
