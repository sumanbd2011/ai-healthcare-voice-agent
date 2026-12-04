/**
 * One lock per key (e.g. per doctor), for in-memory code whose check-then-write must `await`
 * something in the middle. Callers with the SAME key run one after another, in arrival order;
 * different keys never wait for each other.
 *
 *   await mutex.run(doctorId, async () => { await check(); write(); });
 *
 * The SQL Server equivalent is a transaction that locks a row (`WITH (UPDLOCK, HOLDLOCK)`).
 * This only works inside ONE process: several instances need a database or Redis lock.
 */
export class KeyedMutex {
  /** Tail of each key's queue: resolves when the last queued task has finished. */
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;
    try {
      return await task();
    } finally {
      release();
      // Last in the queue: forget the key, so the map doesn't grow forever.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Number of keys with running or queued tasks (for tests). */
  get activeKeys(): number {
    return this.tails.size;
  }
}
