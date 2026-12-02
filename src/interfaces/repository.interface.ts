/** Every persisted record has a string id. */
export interface Entity {
  readonly id: string;
}

/** Fields a caller provides when creating a record (the repository assigns `id`). */
export type CreateInput<T extends Entity> = Omit<T, "id">;

/** Fields a caller may change on update; every field is optional and `id` is immutable. */
export type UpdateInput<T extends Entity> = Partial<Omit<T, "id">>;

/**
 * Generic data-access contract. Services depend on this interface, not on a
 * concrete database, so the in-memory implementation can later be swapped for
 * a SQL Server implementation without touching business logic.
 */
export interface Repository<T extends Entity> {
  findById(id: string): Promise<T | undefined>;
  findAll(): Promise<T[]>;
  create(input: CreateInput<T>): Promise<T>;
  update(id: string, changes: UpdateInput<T>): Promise<T | undefined>;
  delete(id: string): Promise<boolean>;
}
