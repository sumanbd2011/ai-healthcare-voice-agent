/**
 * Runs the Day 3 async examples.
 *
 *   npm run examples:async                  → all examples
 *   npm run examples:async -- voice-pipeline → one example by name
 *
 * These files are for learning only; the API server never imports them.
 */

import { runAsyncAwaitExample } from "./async-await.example.js";
import { runConcurrencyExample } from "./concurrency.example.js";
import { runEventLoopExample } from "./event-loop.example.js";
import { runPromisesExample } from "./promises.example.js";
import { runSequentialVsParallelExample } from "./sequential-vs-parallel.example.js";
import { runTimeoutCancellationExample } from "./timeout-cancellation.example.js";
import { runVoicePipelineExample } from "./voice-pipeline.example.js";

const EXAMPLES = {
  "event-loop": runEventLoopExample,
  promises: runPromisesExample,
  "async-await": runAsyncAwaitExample,
  "sequential-vs-parallel": runSequentialVsParallelExample,
  concurrency: runConcurrencyExample,
  "timeout-cancellation": runTimeoutCancellationExample,
  "voice-pipeline": runVoicePipelineExample,
} as const satisfies Record<string, () => Promise<void>>;

type ExampleName = keyof typeof EXAMPLES;

function isExampleName(value: string): value is ExampleName {
  return Object.hasOwn(EXAMPLES, value);
}

const requested = process.argv[2];
let selected: ExampleName[];

if (requested === undefined) {
  selected = Object.keys(EXAMPLES).filter(isExampleName);
} else if (isExampleName(requested)) {
  selected = [requested];
} else {
  console.error(`Unknown example "${requested}". Available: ${Object.keys(EXAMPLES).join(", ")}`);
  process.exit(1);
}

for (const name of selected) {
  console.log(`\n==================== ${name} ====================`);
  await EXAMPLES[name]();
}
