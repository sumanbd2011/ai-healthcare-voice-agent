/**
 * Topic: async/await, try/catch/finally, sequential vs parallel, error propagation.
 * Run: npm run examples:async -- async-await
 *
 * async/await is syntax on top of promises:
 *   - an `async` function ALWAYS returns a Promise
 *   - `await p` pauses THIS function (not the whole program) until `p` settles
 *   - a rejected `await` throws, so normal try/catch works
 */

import { simulateRequest } from "../../services/simulated-request.service.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { startStopwatch } from "../../utils/timing.js";

const log = (message: string): void => console.log(`  ${message}`);

// ---------------------------------------------------------------------------
// 1. async functions return promises
// ---------------------------------------------------------------------------
async function getClinicName(): Promise<string> {
  return "Demo Clinic"; // automatically wrapped: Promise.resolve("Demo Clinic")
}

async function demoAsyncReturnsPromise(): Promise<void> {
  console.log("\n1) async functions return promises");
  const pending = getClinicName();
  log(`without await: ${pending instanceof Promise ? "a Promise object" : "a value"}`);
  log(`with await:    ${await pending}`);
}

// ---------------------------------------------------------------------------
// 2. try / catch / finally
// ---------------------------------------------------------------------------
async function demoTryCatchFinally(): Promise<void> {
  console.log("\n2) try / catch / finally");
  let connectionOpen = false;
  try {
    connectionOpen = true;
    log("connection opened");
    await simulateRequest({ name: "query", delayMs: 30, result: null, failWith: "database timeout" });
    log("this line never runs");
  } catch (error: unknown) {
    // `error` is `unknown`: anything can be thrown in JavaScript, so narrow it first.
    log(`caught: ${getErrorMessage(error)}`);
  } finally {
    connectionOpen = false; // cleanup ALWAYS runs: success, failure, or early return
    log(`finally: connection closed (open = ${connectionOpen})`);
  }
}

// ---------------------------------------------------------------------------
// 3. Sequential vs parallel
// ---------------------------------------------------------------------------
const fetchProfile = () => simulateRequest({ name: "profile", delayMs: 100, result: "profile" });
const fetchAppointments = () => simulateRequest({ name: "appointments", delayMs: 100, result: "appointments" });
const fetchBilling = () => simulateRequest({ name: "billing", delayMs: 100, result: "billing" });

async function demoSequentialVsParallel(): Promise<void> {
  console.log("\n3) Sequential vs parallel (3 independent 100 ms requests)");

  let sw = startStopwatch();
  const profile = await fetchProfile(); // wait...
  const appointments = await fetchAppointments(); // ...then wait...
  const billing = await fetchBilling(); // ...then wait
  log(`sequential: ${[profile, appointments, billing].join(", ")} in ${sw.elapsed()} ms  (≈ 100 + 100 + 100)`);

  sw = startStopwatch();
  // Start all three FIRST (no await), then wait for them together.
  const [p, a, b] = await Promise.all([fetchProfile(), fetchAppointments(), fetchBilling()]);
  log(`parallel:   ${[p, a, b].join(", ")} in ${sw.elapsed()} ms  (≈ max(100, 100, 100))`);

  // When the second call NEEDS the first call's result, sequential is required:
  sw = startStopwatch();
  const patientId = await simulateRequest({ name: "find", delayMs: 50, result: "demo-1" });
  const history = await simulateRequest({ name: "history", delayMs: 50, result: `history of ${patientId}` });
  log(`dependent (must be sequential): ${history} in ${sw.elapsed()} ms`);
}

// ---------------------------------------------------------------------------
// 4. Error propagation through layers
// ---------------------------------------------------------------------------
async function repositoryFindPatient(id: string): Promise<string> {
  return simulateRequest({ name: "db", delayMs: 20, result: id, failWith: "connection refused" });
}

async function serviceGetPatient(id: string): Promise<string> {
  // No try/catch here: the rejection simply propagates to OUR caller.
  return repositoryFindPatient(id);
}

async function controllerHandleRequest(id: string): Promise<string> {
  try {
    return await serviceGetPatient(id);
  } catch (error: unknown) {
    // Catch where you can DO something useful (respond, retry, fall back).
    // In Express 5, you could also just let it propagate to the error middleware.
    return `responded with 503 (${getErrorMessage(error)})`;
  }
}

async function demoErrorPropagation(): Promise<void> {
  console.log("\n4) Error propagation: repository → service → controller");
  log(await controllerHandleRequest("demo-1"));
}

// ---------------------------------------------------------------------------
// 5. Common pitfalls
// ---------------------------------------------------------------------------
async function demoPitfalls(): Promise<void> {
  console.log("\n5) Pitfalls");

  // Pitfall A: forEach does NOT wait for async callbacks.
  const ids = ["a", "b", "c"];
  const processed: string[] = [];
  ids.forEach(async (id) => {
    await simulateRequest({ name: id, delayMs: 10, result: id });
    processed.push(id);
  });
  log(`forEach + async: processed right after = [${processed.join(", ")}]  (empty: nothing waited)`);
  await simulateRequest({ name: "wait", delayMs: 30, result: null });

  // Fix: for...of (sequential) or Promise.all(map) (parallel).
  const results = await Promise.all(ids.map((id) => simulateRequest({ name: id, delayMs: 10, result: id })));
  log(`Promise.all + map:  [${results.join(", ")}]`);

  // Pitfall B: a promise that rejects with no handler crashes Node (unhandled rejection).
  // Always await it, return it, or attach .catch(): never "fire and forget" a promise that can fail.
  log("never leave a promise without await/.catch: an unhandled rejection terminates Node");
}

export async function runAsyncAwaitExample(): Promise<void> {
  await demoAsyncReturnsPromise();
  await demoTryCatchFinally();
  await demoSequentialVsParallel();
  await demoErrorPropagation();
  await demoPitfalls();
}
