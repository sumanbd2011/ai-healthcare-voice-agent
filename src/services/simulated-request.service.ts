import type { NamedTask, SimulatedRequestSpec } from "../interfaces/processing.interface.js";
import { delay } from "../utils/async.js";

/**
 * Pretends to call an external API: waits `delayMs` (non-blocking, like real network I/O),
 * then resolves with `result` or rejects with `failWith`. Cancellable through `signal`.
 */
export async function simulateRequest<T>(spec: SimulatedRequestSpec<T>, signal?: AbortSignal): Promise<T> {
  await delay(spec.delayMs, signal);
  if (spec.failWith !== undefined) {
    throw new Error(spec.failWith);
  }
  return spec.result;
}

/** Wraps a spec as a NamedTask so it can be passed to the processing services. */
export function toSimulatedTask<T>(spec: SimulatedRequestSpec<T>): NamedTask<T> {
  return { name: spec.name, run: (signal) => simulateRequest(spec, signal) };
}

/** Three independent requests a voice agent might make when a call starts. */
export function createIndependentRequestSpecs(
  delaysMs: { patientProfile: number; appointments: number; clinicHours: number } = {
    patientProfile: 300,
    appointments: 200,
    clinicHours: 100,
  },
): SimulatedRequestSpec<Record<string, unknown>>[] {
  return [
    {
      name: "patientProfile",
      delayMs: delaysMs.patientProfile,
      result: { patientId: "demo-patient-1", preferredLanguage: "en" },
    },
    {
      name: "appointments",
      delayMs: delaysMs.appointments,
      result: { upcoming: 1, nextAppointment: "2026-12-10T09:30:00Z" },
    },
    {
      name: "clinicHours",
      delayMs: delaysMs.clinicHours,
      result: { open: "08:00", close: "17:00", timezone: "UTC" },
    },
  ];
}
