/**
 * Topic: async/await and error handling.
 */

import { setTimeout as delay } from "node:timers/promises";

import { err, ok, type Result } from "../../types/result.types.js";
import { AppError, isAppError } from "../../utils/app-error.js";

interface Slot {
  startsAt: string;
  available: boolean;
}

// An async function always returns a Promise. `await` pauses until it settles.
async function fetchSlots(day: string): Promise<Slot[]> {
  await delay(5); // stands in for a database or HTTP call
  return [
    { startsAt: `${day}T09:00:00Z`, available: true },
    { startsAt: `${day}T10:00:00Z`, available: false },
  ];
}

async function bookSlot(startsAt: string): Promise<string> {
  await delay(5);
  if (startsAt.endsWith("10:00:00Z")) {
    // Throwing inside an async function rejects its Promise.
    throw AppError.conflict("That slot is already booked", { startsAt });
  }
  return `confirmation-${startsAt}`;
}

// Style 1: try/catch. In TypeScript the caught value is `unknown` — narrow before use.
async function tryBooking(startsAt: string): Promise<void> {
  try {
    const confirmation = await bookSlot(startsAt);
    console.log("Booked:", confirmation);
  } catch (error: unknown) {
    if (isAppError(error)) {
      console.log(`Booking failed [${error.code} ${error.statusCode}]:`, error.message);
    } else if (error instanceof Error) {
      console.log("Unexpected error:", error.message);
    } else {
      console.log("Unknown thrown value:", error);
    }
  }
}

// Style 2: return a Result instead of throwing, for expected outcomes.
function parseDurationMinutes(input: string): Result<number, string> {
  const minutes = Number(input);
  if (!Number.isInteger(minutes) || minutes <= 0) {
    return err(`"${input}" is not a positive whole number of minutes`);
  }
  return ok(minutes);
}

export async function runAsyncAndErrorsExample(): Promise<void> {
  // Run independent async work in parallel with Promise.all.
  const [monday, tuesday] = await Promise.all([fetchSlots("2026-01-05"), fetchSlots("2026-01-06")]);
  console.log("Available slots:", [...monday, ...tuesday].filter((slot) => slot.available).length);

  await tryBooking("2026-01-05T09:00:00Z");
  await tryBooking("2026-01-05T10:00:00Z");

  // Promise.allSettled: get every outcome, even when some fail.
  const outcomes = await Promise.allSettled([bookSlot("2026-01-06T09:00:00Z"), bookSlot("2026-01-06T10:00:00Z")]);
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      console.log("Settled (fulfilled):", outcome.value);
    } else {
      const reason: unknown = outcome.reason; // rejection reasons are untyped
      console.log("Settled (rejected):", reason instanceof Error ? reason.message : String(reason));
    }
  }

  for (const input of ["30", "abc"]) {
    const result = parseDurationMinutes(input);
    console.log(result.ok ? `Duration: ${result.value} min` : `Invalid: ${result.error}`);
  }
}
