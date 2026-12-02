/** An asynchronous unit of work with a name, so its timing can be reported. */
export interface NamedTask<T> {
  name: string;
  run: (signal?: AbortSignal) => Promise<T>;
}

/** When a task ran, relative to the start of its batch (milliseconds). */
export interface TaskTiming {
  name: string;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
}

/** A finished task: its timing plus either its value or its error message. Never lost, never thrown. */
export type TaskOutcome<T> = TaskTiming &
  ({ status: "fulfilled"; value: T } | { status: "rejected"; error: string });

export type ProcessingMode = "sequential" | "parallel" | "limited";

export interface ProcessingReport<T> {
  mode: ProcessingMode;
  /** Wall-clock time from first start to last finish. */
  totalDurationMs: number;
  /** Sum of every task's own duration: what sequential execution would cost. */
  sumOfTaskDurationsMs: number;
  /** Highest number of tasks that were in flight at the same moment. */
  peakConcurrency: number;
  fulfilledCount: number;
  rejectedCount: number;
  /** Always in the same order as the input tasks. */
  outcomes: TaskOutcome<T>[];
}

/** Configuration for a fake API call: how long it takes and whether it fails. */
export interface SimulatedRequestSpec<T> {
  name: string;
  delayMs: number;
  result: T;
  /** If set, the request rejects with this message after its delay. */
  failWith?: string;
}
