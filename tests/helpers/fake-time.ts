import { mock } from "node:test";

// Captured before any test mocks timers. setImmediate is never mocked here; it is
// how we let all pending promise callbacks run between two fake milliseconds.
const realSetImmediate = setImmediate;
const flushPromises = () => new Promise<void>((resolve) => realSetImmediate(resolve));

export interface FakeClock {
  /** Fake milliseconds since the clock started. */
  readonly now: number;
  /** Moves time forward 1 ms at a time, running due timers and their promise callbacks. */
  advance(ms: number): Promise<void>;
  /** Advances time until `promise` settles, then returns (or throws) its result. */
  run<T>(promise: Promise<T>, maxMs?: number): Promise<T>;
}

/**
 * Runs `fn` with fake time: setTimeout, Date and performance.now all follow a virtual
 * clock that only moves when the test advances it. Durations become exact (a 40 ms
 * delay takes exactly 40 fake ms), so tests can assert precise timelines and are
 * immune to machine load. Everything is restored afterwards, even on failure.
 */
export async function withFakeTime<T>(fn: (clock: FakeClock) => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const performanceNow = mock.method(performance, "now", () => Date.now());

  const clock: FakeClock = {
    get now() {
      return Date.now();
    },
    async advance(ms: number) {
      await flushPromises();
      for (let i = 0; i < ms; i += 1) {
        mock.timers.tick(1);
        await flushPromises();
      }
    },
    async run<R>(promise: Promise<R>, maxMs = 60_000): Promise<R> {
      let settled = false;
      const observed = promise.finally(() => {
        settled = true;
      });
      observed.catch(() => undefined); // the rejection is re-thrown by `await observed` below
      await flushPromises();
      for (let elapsed = 0; !settled; elapsed += 1) {
        if (elapsed >= maxMs) throw new Error(`Promise did not settle within ${maxMs} fake ms`);
        mock.timers.tick(1);
        await flushPromises();
      }
      return observed;
    },
  };

  try {
    return await fn(clock);
  } finally {
    performanceNow.mock.restore();
    mock.timers.reset();
  }
}
