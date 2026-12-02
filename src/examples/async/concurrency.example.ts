/**
 * Topic: concurrency limiting.
 * Run: npm run examples:async -- concurrency
 *
 * Problem: you need to synthesize 8 audio clips. Promise.all would fire 8 requests at
 * once; the TTS provider allows 3 concurrent requests and answers the rest with 429.
 * Solution: a limiter runs at most N tasks; the others wait in a FIFO queue and start
 * as soon as a slot frees up.
 *
 *   limit = 3     slot 1 |task1|task4   |task7|
 *                 slot 2 |task2  |task5|task8  |
 *                 slot 3 |task3|task6     |
 */

import { ConcurrencyLimiter, runWithConcurrencyLimit } from "../../services/concurrency.service.js";
import { toSimulatedTask } from "../../services/simulated-request.service.js";
import { delay } from "../../utils/async.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { startStopwatch } from "../../utils/timing.js";

async function demoLiveLimiter(): Promise<void> {
  console.log("\n1) Live view: 8 tasks, limit 3");
  const limiter = new ConcurrencyLimiter(3);
  const clock = startStopwatch();
  const at = (): string => `${String(Math.round(clock.elapsed())).padStart(4)} ms`;

  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_unused, index) => {
      const name = `clip-${index + 1}`;
      return limiter.run(async () => {
        console.log(`  ${at()}  start ${name}   (active ${limiter.stats.active}, queued ${limiter.stats.pending})`);
        await delay(80 + (index % 3) * 40);
        if (index === 5) throw new Error(`${name}: provider returned 500`);
        console.log(`  ${at()}  done  ${name}`);
        return name;
      });
    }),
  );

  const failed = results.filter((r) => r.status === "rejected");
  console.log(`  results: ${results.length - failed.length} fulfilled, ${failed.length} rejected`);
  failed.forEach((r) => r.status === "rejected" && console.log(`    rejected: ${getErrorMessage(r.reason)}`));
  console.log(`  stats: ${JSON.stringify(limiter.stats)}`);
  // Expected: "active" never exceeds 3, the failure doesn't stop clip-7 and clip-8,
  // and peakActive = 3.
}

async function demoLimitComparison(): Promise<void> {
  console.log("\n2) Same 6 tasks (100 ms each) with different limits");
  const tasks = Array.from({ length: 6 }, (_unused, index) =>
    toSimulatedTask({ name: `task-${index + 1}`, delayMs: 100, result: index }),
  );
  for (const limit of [1, 2, 3, 6]) {
    const report = await runWithConcurrencyLimit(tasks, limit);
    console.log(`  limit ${limit}: ${String(report.totalDurationMs).padStart(6)} ms, peak ${report.peakConcurrency}`);
  }
  // Expected ≈ 600 / 300 / 200 / 100 ms: total ≈ ceil(tasks / limit) × task duration.
}

export async function runConcurrencyExample(): Promise<void> {
  await demoLiveLimiter();
  await demoLimitComparison();
}
