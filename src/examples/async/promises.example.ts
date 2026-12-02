/**
 * Topic: Promise fundamentals.
 * Run: npm run examples:async -- promises
 *
 * A Promise is an object representing a value that will exist LATER.
 * It is always in one of three states:
 *   pending   → still working
 *   fulfilled → finished with a value   (resolve was called)
 *   rejected  → finished with an error  (reject was called / something threw)
 * Once fulfilled or rejected it is "settled" and never changes again.
 */

import { simulateRequest } from "../../services/simulated-request.service.js";
import { getErrorMessage } from "../../utils/error-message.js";
import { startStopwatch } from "../../utils/timing.js";

const log = (message: string): void => console.log(`  ${message}`);

// ---------------------------------------------------------------------------
// 1. Creating a promise: wrap callback-style work with `new Promise`
// ---------------------------------------------------------------------------
function checkInsuranceEligibility(memberId: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    setTimeout(() => {
      if (memberId.trim() === "") {
        reject(new Error("memberId is required")); // → rejected
        return;
      }
      resolve(memberId.startsWith("INS-")); // → fulfilled
    }, 50);
  });
}

async function demoCreateResolveReject(): Promise<void> {
  console.log("\n1) new Promise, resolve and reject");
  const eligible = await checkInsuranceEligibility("INS-1001");
  log(`resolved: eligible = ${eligible}`);

  await checkInsuranceEligibility("").catch((error: unknown) => log(`rejected: ${getErrorMessage(error)}`));

  // Shortcuts for already-known values:
  log(`Promise.resolve(42) → ${await Promise.resolve(42)}`);
  await Promise.reject(new Error("instant failure")).catch((error: unknown) =>
    log(`Promise.reject(...) → ${getErrorMessage(error)}`),
  );
}

// ---------------------------------------------------------------------------
// 2. Chaining: each .then returns a NEW promise
// ---------------------------------------------------------------------------
async function demoChaining(): Promise<void> {
  console.log("\n2) Chaining .then / .catch / .finally");
  await simulateRequest({ name: "lookup", delayMs: 30, result: { patientId: "demo-1" } })
    .then((patient) => {
      log(`then #1: found ${patient.patientId}`);
      // Returning a promise from .then makes the chain wait for it.
      return simulateRequest({ name: "appointments", delayMs: 30, result: ["2026-12-10 09:30"] });
    })
    .then((appointments) => {
      log(`then #2: ${appointments.length} appointment(s)`);
      throw new Error("calendar service unavailable"); // jumps to the next .catch
    })
    .then(() => log("then #3: SKIPPED because the previous step threw"))
    .catch((error: unknown) => log(`catch: ${getErrorMessage(error)}`))
    .finally(() => log("finally: runs whether it succeeded or failed (cleanup goes here)"));
  // Expected: then #1 → then #2 → catch → finally   (then #3 is skipped)
}

// ---------------------------------------------------------------------------
// 3. Combinators
// ---------------------------------------------------------------------------
const fast = () => simulateRequest({ name: "fast", delayMs: 50, result: "fast" });
const slow = () => simulateRequest({ name: "slow", delayMs: 150, result: "slow" });
const failing = () => simulateRequest({ name: "failing", delayMs: 100, result: "never", failWith: "failing request" });

async function demoCombinators(): Promise<void> {
  console.log("\n3) Promise combinators");

  // all: waits for ALL; rejects as soon as ANY rejects (fail fast).
  let sw = startStopwatch();
  log(`Promise.all([fast, slow]) → ${JSON.stringify(await Promise.all([fast(), slow()]))} in ${sw.elapsed()} ms`);
  sw = startStopwatch();
  await Promise.all([fast(), failing(), slow()]).catch((error: unknown) =>
    log(`Promise.all with a failure → rejected "${getErrorMessage(error)}" after ${sw.elapsed()} ms (didn't wait for slow)`),
  );

  // allSettled: waits for ALL; never rejects; reports each outcome.
  const settled = await Promise.allSettled([fast(), failing(), slow()]);
  log(`Promise.allSettled → ${settled.map((s) => (s.status === "fulfilled" ? `✔ ${s.value}` : `✘ ${getErrorMessage(s.reason)}`)).join(", ")}`);

  // race: settles like the FIRST promise to settle (fulfilled OR rejected).
  log(`Promise.race([slow, fast]) → ${await Promise.race([slow(), fast()])}`);
  await Promise.race([slow(), failing()]).catch((error: unknown) =>
    log(`Promise.race([slow, failing]) → rejected "${getErrorMessage(error)}" (failing settled first)`),
  );

  // any: fulfills with the first SUCCESS; rejects only if ALL fail (AggregateError).
  log(`Promise.any([failing, slow]) → ${await Promise.any([failing(), slow()])} (ignores the failure)`);
  await Promise.any([failing(), failing()]).catch((error: unknown) => {
    if (error instanceof AggregateError) log(`Promise.any all failed → AggregateError with ${error.errors.length} errors`);
  });
}

// Summary:
//   Promise.all        all must succeed       → array of values  | rejects on first failure
//   Promise.allSettled want every outcome     → array of {status} | never rejects
//   Promise.race       first to settle wins   → that value/error  (timeouts are built with this)
//   Promise.any        first success wins     → that value        | AggregateError if all fail (fallback providers)

export async function runPromisesExample(): Promise<void> {
  await demoCreateResolveReject();
  await demoChaining();
  await demoCombinators();
}
