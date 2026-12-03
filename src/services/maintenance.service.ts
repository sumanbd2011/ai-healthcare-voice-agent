import { DatabaseQueryError } from "../infrastructure/database/database-errors.js";
import type { ExpiringStore } from "../interfaces/maintenance.interface.js";
import { logger } from "../utils/logger.js";

export const MAINTENANCE_DEFAULTS = {
  /** Pause between two cleanup runs (measured from the end of one run to the start of the next). */
  intervalMs: 60_000,
  /** Rows per DELETE TOP (n): short statements, few locks, no lock escalation (which starts near 5,000). */
  batchSize: 500,
  /** Cap per store per run, so one run can't keep the database busy for long; the rest waits for the next run. */
  maxBatchesPerRun: 20,
} as const;

export interface MaintenanceTask {
  /** Shown in logs, e.g. "realtime-tickets". */
  readonly name: string;
  readonly store: ExpiringStore;
}

export interface MaintenanceOptions {
  intervalMs?: number;
  batchSize?: number;
  maxBatchesPerRun?: number;
}

/** Rows deleted per task name in one run. */
export type MaintenanceReport = Record<string, number>;

/**
 * Deletes expired rows (tickets, idempotency keys) in the background.
 *
 * - Uses a chain of setTimeout calls, not setInterval: the next run is scheduled only after
 *   the previous one finished, so runs never overlap even when the database is slow.
 * - Deletes in batches (DELETE TOP (n)) until a batch comes back short or the cap is reached.
 * - A failing store is logged (reason code only) and retried next run; it never crashes the app
 *   and never stops the other stores' cleanup.
 * - The timer is unref'd: it never keeps the process alive on its own. stop() waits for a run in
 *   progress, so server.ts can close the database pool safely afterwards.
 *
 * Running several instances is fine: each one deletes only rows that are already expired, and
 * two instances deleting the same rows simply find fewer to delete.
 */
export class MaintenanceService {
  private readonly tasks: readonly MaintenanceTask[];
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly maxBatchesPerRun: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<MaintenanceReport> | undefined;
  private started = false;
  /** Set by stop(): a run in progress finishes after its current batch. */
  private stopping = false;

  constructor(tasks: readonly MaintenanceTask[], options: MaintenanceOptions = {}) {
    this.tasks = tasks;
    this.intervalMs = options.intervalMs ?? MAINTENANCE_DEFAULTS.intervalMs;
    this.batchSize = options.batchSize ?? MAINTENANCE_DEFAULTS.batchSize;
    this.maxBatchesPerRun = options.maxBatchesPerRun ?? MAINTENANCE_DEFAULTS.maxBatchesPerRun;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.scheduleNext();
  }

  /** Stops scheduling, and waits for a run that is in progress (it stops after its current batch). */
  async stop(): Promise<void> {
    this.started = false;
    this.stopping = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One cleanup pass over every store. Never rejects. */
  runOnce(): Promise<MaintenanceReport> {
    this.running ??= this.cleanAll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private scheduleNext(): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runOnce().then(() => this.scheduleNext());
    }, this.intervalMs);
    this.timer.unref();
  }

  private async cleanAll(): Promise<MaintenanceReport> {
    const report: MaintenanceReport = {};
    for (const task of this.tasks) {
      report[task.name] = await this.clean(task);
    }
    return report;
  }

  private async clean(task: MaintenanceTask): Promise<number> {
    let deleted = 0;
    try {
      for (let batch = 0; batch < this.maxBatchesPerRun; batch += 1) {
        const count = await task.store.deleteExpired(this.batchSize);
        deleted += count;
        // A short batch means nothing expired is left. After stop(), finish quickly.
        if (count < this.batchSize || this.stopping) break;
      }
    } catch (error) {
      const reason = error instanceof DatabaseQueryError ? error.code : "UNEXPECTED_ERROR";
      logger.warn("Expired-row cleanup failed; will retry on the next run", { task: task.name, reason, deleted });
      return deleted;
    }
    if (deleted > 0) logger.debug("Expired rows deleted", { task: task.name, deleted });
    return deleted;
  }
}
