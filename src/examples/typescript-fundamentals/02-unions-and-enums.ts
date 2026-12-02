/**
 * Topic: union types, discriminated unions, enums and const-based alternatives.
 */

// --- Union of literals: the value must be one of these exact strings ---
type AppointmentStatus = "scheduled" | "confirmed" | "cancelled" | "completed";

// --- TypeScript enum ---
// Generates a real JavaScript object at runtime.
enum CallDirection {
  Inbound = "INBOUND",
  Outbound = "OUTBOUND",
}

// --- Const-object alternative (the style used in src/constants) ---
// Plain JavaScript plus `as const`; no special TypeScript syntax is emitted.
const CALL_CHANNEL = {
  PHONE: "phone",
  WEB: "web",
} as const;

type CallChannel = (typeof CALL_CHANNEL)[keyof typeof CALL_CHANNEL]; // "phone" | "web"

// --- Discriminated union: each member has a shared literal field (`kind`) ---
type CallEvent =
  | { kind: "started"; at: Date }
  | { kind: "transcribed"; text: string }
  | { kind: "ended"; durationSeconds: number };

function describeEvent(event: CallEvent): string {
  // Checking `kind` narrows the type, so only the right fields are accessible.
  switch (event.kind) {
    case "started":
      return `Call started at ${event.at.toISOString()}`;
    case "transcribed":
      return `Caller said: "${event.text}"`;
    case "ended":
      return `Call ended after ${event.durationSeconds}s`;
    default: {
      // Exhaustiveness check: if a new `kind` is added and not handled above,
      // this line stops compiling because `event` is no longer `never`.
      const unhandled: never = event;
      return unhandled;
    }
  }
}

function canReschedule(status: AppointmentStatus): boolean {
  return status === "scheduled" || status === "confirmed";
}

export function runUnionsAndEnumsExample(): void {
  const status: AppointmentStatus = "confirmed";
  // const bad: AppointmentStatus = "maybe"; // Error: not assignable to AppointmentStatus

  const direction = CallDirection.Inbound;
  const channel: CallChannel = CALL_CHANNEL.PHONE;

  console.log("Can reschedule confirmed appointment:", canReschedule(status));
  console.log("Enum value:", direction, "| const value:", channel);

  const events: CallEvent[] = [
    { kind: "started", at: new Date("2026-01-01T09:00:00Z") },
    { kind: "transcribed", text: "I'd like to book an appointment" },
    { kind: "ended", durationSeconds: 95 },
  ];
  events.forEach((event) => console.log(describeEvent(event)));
}
