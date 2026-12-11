import { createHash } from "node:crypto";

import { z } from "zod";

import { ERROR_CODES } from "../../../constants/error-codes.js";
import { AppError } from "../../../utils/app-error.js";
import { listAppointmentsQuerySchema } from "../../appointments/appointment.schemas.js";
import type { AppointmentService } from "../../appointments/appointment.service.js";
import { instantSchema } from "../../availability/availability.schemas.js";
import { todayIn } from "../../availability/clinic-time.js";
import { SPECIALIZATIONS } from "../../doctors/doctor.constants.js";
import { listDoctorsQuerySchema } from "../../doctors/doctor.schemas.js";
import type { DoctorService } from "../../doctors/doctor.service.js";
import type { PatientEntity } from "../../patients/patient.entity.js";
import type { PatientRepository } from "../../patients/patient.repository.js";
import { defineTool, ToolRefusal, ToolRegistry, type Tool } from "../tools/tool-registry.js";
import { MODEL_HANDOFF_REASONS, type CallSession } from "./call-session.js";
import { nameMatches, nameWords } from "./identity-check.js";

/** At most this many slots go back to the model: enough to offer a few, few enough to stay short. */
export const MAX_SLOTS_RETURNED = 8;
export const MAX_SLOT_DAYS_PER_CALL = 7;
export const MAX_APPOINTMENTS_RETURNED = 5;
export const MAX_DOCTORS_RETURNED = 5;
/** Patients sharing one phone looked at per number (families share phones). */
const PHONE_CANDIDATES = 10;

export interface ReceptionistToolDeps {
  doctors: DoctorService;
  appointments: AppointmentService;
  /** Read only for the identity check: the stored name and date of birth are compared, never returned. */
  patients: PatientRepository;
  clinicName: string;
  timeZone: string;
  now?: () => Date;
}

const E164 = /^\+[1-9]\d{7,14}$/;

/** "Tuesday 8 January at 10:30" (the year only when it is not this year), in the clinic's zone. */
export function spokenDateTime(instant: string, timeZone: string, now: Date): string {
  const local = Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone);
  const thisYear = todayIn(timeZone, now).year;
  const weekday = local.toPlainDate().toLocaleString("en-GB", { weekday: "long" });
  const month = local.toPlainDate().toLocaleString("en-GB", { month: "long" });
  const year = local.year === thisYear ? "" : ` ${String(local.year)}`;
  const time = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
  return `${weekday} ${String(local.day)} ${month}${year} at ${time}`;
}

/** Words a caller puts before a doctor's name ("Doctor Hossain", "Dr. Hossain"). */
const DOCTOR_TITLES: ReadonlySet<string> = new Set(["dr", "doctor", "prof", "professor"]);

const NOT_VERIFIED = () =>
  new ToolRefusal(
    "not_verified",
    "First confirm who the caller is: ask for their full name and date of birth and call verify_identity.",
  );

/** Service errors the model can act on → refusals with guidance; anything else stays an error ("tool_failed"). */
function asRefusal(error: unknown, notFound: ToolRefusal): unknown {
  if (!(error instanceof AppError)) return error;
  switch (error.code) {
    case ERROR_CODES.NOT_FOUND:
      return notFound;
    case ERROR_CODES.SLOT_UNAVAILABLE:
      return new ToolRefusal("slot_unavailable", "That time is no longer free. Offer other times from list_slots.");
    case ERROR_CODES.VALIDATION_ERROR:
      return new ToolRefusal("invalid_time", "Use a startsAt value exactly as list_slots returned it, for a future slot.");
    case ERROR_CODES.CONFLICT:
      return new ToolRefusal("not_changeable", "This appointment is cancelled or has already started, so it cannot be changed.");
    case ERROR_CODES.PRECONDITION_FAILED:
      return new ToolRefusal("changed_meanwhile", "Someone else just changed this appointment. Read it again with list_my_appointments.");
    case ERROR_CODES.IDEMPOTENCY_KEY_REUSED:
      return new ToolRefusal("already_booked", "This appointment was already booked earlier in this call. Check list_my_appointments.");
    default:
      return error;
  }
}

/** Bookings of the same doctor, patient and time in one call (each after cancelling or moving the one before). */
const MAX_BOOKING_ATTEMPTS = 5;

const DOCTOR_NOT_FOUND = new ToolRefusal("doctor_not_found", "Use a doctorId returned by find_doctors.");
const APPOINTMENT_NOT_FOUND = new ToolRefusal("appointment_not_found", "Use an appointmentId returned by list_my_appointments.");

/**
 * The receptionist's tools for ONE call. Everything goes through the Phase 2 services (their slot
 * grid, double-booking protection, idempotency, If-Match), as the session's own principal; on top,
 * every tool that touches a patient requires the caller to be verified and only reaches the verified
 * patient's records ("not yours" and "missing" give the same answer).
 *
 * What the model gets back is the minimum to talk: IDs, doctor names, spoken times. Never a date of
 * birth, phone number, MRN or visit reason, and never which part of an identity check was wrong.
 */
export function createReceptionistTools(deps: ReceptionistToolDeps, session: CallSession): ToolRegistry {
  const now = deps.now ?? (() => new Date());
  const { actor } = session;
  const when = (instant: string) => spokenDateTime(instant, deps.timeZone, now());

  /** null when the doctor cannot be read (e.g. deleted meanwhile): a name is never worth failing a booking that succeeded. */
  const doctorName = async (doctorId: string): Promise<string | null> => {
    try {
      return (await deps.doctors.getById(doctorId, actor)).doctor.fullName;
    } catch {
      return null;
    }
  };

  /** The verified patient's own appointment, or the same refusal for "missing" and "someone else's". */
  const ownAppointment = async (appointmentId: string) => {
    const patientId = session.verifiedPatientId;
    if (patientId === null) throw NOT_VERIFIED();
    let found;
    try {
      found = await deps.appointments.getById(appointmentId, actor);
    } catch (error) {
      throw asRefusal(error, APPOINTMENT_NOT_FOUND);
    }
    if (found.appointment.patientId !== patientId) throw APPOINTMENT_NOT_FOUND;
    return found;
  };

  const tools: Tool[] = [
    defineTool({
      name: "clinic_info",
      description: "The clinic's name, time zone, and today's date and the time now in the clinic. Use it to work out dates such as \"next Tuesday\".",
      parameters: z.strictObject({}),
      execute: async () => ({
        clinicName: deps.clinicName,
        timeZone: deps.timeZone,
        today: todayIn(deps.timeZone, now()).toString(),
        now: when(now().toISOString()),
      }),
    }),

    defineTool({
      name: "find_doctors",
      description: `Finds the clinic's doctors by name and/or specialization (at most ${MAX_DOCTORS_RETURNED}). Returns doctorId, name, specialization and whether they accept new patients.`,
      parameters: z.strictObject({
        name: z.string().trim().min(1).max(100).optional().describe("The doctor's name as the caller said it: first, last or both"),
        specialization: z.enum(SPECIALIZATIONS).optional(),
      }),
      execute: async ({ name, specialization }) => {
        // Callers say "Doctor Nadia Hossain"; the search matches one name field at a time. So: search
        // by the last word said, then keep the doctors whose name has every word said (6.5 finding).
        // The search gets the word as said (accents kept: the database collation is accent-sensitive).
        const spoken = (name ?? "").split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "" && !DOCTOR_TITLES.has(word.toLowerCase()));
        if (name !== undefined && spoken.length === 0) return { doctors: [], moreMatches: false };
        const said = nameWords(spoken.join(" "));
        const query = listDoctorsQuerySchema.parse({ page: 1, pageSize: MAX_DOCTORS_RETURNED, search: spoken.at(-1), specialization });
        const { items, pagination } = await deps.doctors.list(query, actor);
        const found = items.filter((doctor) => {
          const words = nameWords(doctor.fullName);
          return said.every((word) => words.includes(word));
        });
        return {
          doctors: found.map((doctor) => ({
            doctorId: doctor.id,
            name: doctor.fullName,
            specialization: doctor.specialization,
            acceptingNewPatients: doctor.isAcceptingNewPatients,
          })),
          moreMatches: pagination.totalRecords > items.length,
        };
      },
    }),

    defineTool({
      name: "list_slots",
      description: `Free appointment times of one doctor, in clinic time, from a date for 1-${MAX_SLOT_DAYS_PER_CALL} days (at most ${MAX_SLOTS_RETURNED}, earliest first). To book, pass a slot's startsAt unchanged.`,
      parameters: z.strictObject({
        doctorId: z.guid(),
        date: z.iso.date().optional().describe("First day, YYYY-MM-DD in clinic time. Default: today."),
        days: z.int().min(1).max(MAX_SLOT_DAYS_PER_CALL).default(1).describe("How many days from date"),
      }),
      execute: async ({ doctorId, date, days }) => {
        const from = date === undefined ? todayIn(deps.timeZone, now()) : Temporal.PlainDate.from(date);
        let result;
        try {
          result = await deps.appointments.freeSlots(doctorId, { from: from.toString(), to: from.add({ days: days - 1 }).toString() });
        } catch (error) {
          throw asRefusal(error, DOCTOR_NOT_FOUND);
        }
        return {
          doctorId: result.doctorId,
          slotMinutes: result.slotMinutes,
          slots: result.slots.slice(0, MAX_SLOTS_RETURNED).map((slot) => ({ startsAt: slot.startsAt, when: when(slot.startsAt) })),
          moreAvailable: result.slots.length > MAX_SLOTS_RETURNED,
        };
      },
    }),

    defineTool({
      name: "verify_identity",
      description:
        "Confirms who the caller is (or the patient they call for) before anything about a patient is shared or changed. " +
        "Pass the full name and date of birth exactly as the caller said them. If they call from a number the clinic does not have, also ask for the phone number registered with the clinic. " +
        "Returns verified true/false only; after several failures it is locked and the caller must be transferred.",
      parameters: z.strictObject({
        fullName: z.string().trim().min(1).max(100),
        dateOfBirth: z.iso.date().describe("YYYY-MM-DD"),
        phone: z.string().trim().regex(E164, "phone must be in international format, e.g. +8801711000111").optional().describe("The registered phone number, international format"),
      }),
      execute: async ({ fullName, dateOfBirth, phone }) => {
        if (session.verificationLocked) {
          throw new ToolRefusal("verification_locked", "Too many failed checks. Offer to transfer the caller to a member of staff (transfer_to_human).");
        }
        const phones = [...new Set([session.callerPhone, phone ?? null].filter((value): value is string => value !== null))];
        if (phones.length === 0) {
          throw new ToolRefusal("phone_needed", "Ask for the phone number registered with the clinic, then call verify_identity again with it.");
        }
        const candidates = new Map<string, PatientEntity>();
        for (const number of phones) {
          for (const patient of await deps.patients.findByPhone(number, PHONE_CANDIDATES)) candidates.set(patient.id, patient);
        }
        const matches = [...candidates.values()].filter(
          (patient) => patient.dateOfBirth === dateOfBirth && nameMatches(fullName, patient.firstName, patient.lastName),
        );
        const [match] = matches;
        if (matches.length === 1 && match !== undefined) {
          session.markVerified(match.id);
          return { verified: true };
        }
        // No match, or two records with the same name, birthday and phone: never guess between them.
        const attemptsLeft = session.markVerificationFailed();
        return { verified: false, attemptsLeft };
      },
    }),

    defineTool({
      name: "list_my_appointments",
      description: `The verified patient's upcoming booked appointments (at most ${MAX_APPOINTMENTS_RETURNED}, soonest first), with their appointmentId.`,
      parameters: z.strictObject({}),
      execute: async () => {
        const patientId = session.verifiedPatientId;
        if (patientId === null) throw NOT_VERIFIED();
        const query = listAppointmentsQuerySchema.parse({
          page: 1,
          pageSize: MAX_APPOINTMENTS_RETURNED,
          patientId,
          status: "booked",
          from: now().toISOString(),
          sortOrder: "asc",
        });
        const { items, pagination } = await deps.appointments.list(query, actor);
        const names = new Map<string, string | null>();
        for (const id of new Set(items.map((item) => item.doctorId))) names.set(id, await doctorName(id));
        return {
          appointments: items.map((item) => ({ appointmentId: item.id, doctor: names.get(item.doctorId) ?? null, startsAt: item.startsAt, when: when(item.startsAt) })),
          moreAppointments: pagination.totalRecords > items.length,
        };
      },
    }),

    defineTool({
      name: "book_appointment",
      description: "Books a free slot (startsAt from list_slots) with a doctor for the verified patient. Asking again for the same doctor and time in this call does not book twice.",
      parameters: z.strictObject({
        doctorId: z.guid(),
        startsAt: instantSchema,
        reason: z.string().trim().min(1).max(200).optional().describe("A few words on why, if the caller offered it"),
      }),
      execute: async ({ doctorId, startsAt, reason }) => {
        const patientId = session.verifiedPatientId;
        if (patientId === null) throw NOT_VERIFIED();
        // One key per (call, doctor, patient, time): a repeated request in this call is a retry, not a second booking.
        // A replay of a booking that was cancelled or moved since is not "already booked": the next key books again.
        let result;
        for (let attempt = 0; ; attempt += 1) {
          const key = `agent-${createHash("sha256").update(`${doctorId.toLowerCase()}|${patientId}|${startsAt}|${attempt}`).digest("hex").slice(0, 40)}`;
          try {
            result = await deps.appointments.book({ doctorId, patientId, startsAt, reason: reason ?? null }, key, actor);
          } catch (error) {
            throw asRefusal(error, DOCTOR_NOT_FOUND);
          }
          const stillThere = result.appointment.status === "booked" && Date.parse(result.appointment.startsAt) === Date.parse(startsAt);
          if (!result.replayed || stillThere) break;
          if (attempt + 1 >= MAX_BOOKING_ATTEMPTS) throw new ToolRefusal("too_many_bookings", "This time was booked and changed too often in this call. Transfer the caller to staff.");
        }
        return {
          booked: true,
          appointmentId: result.appointment.id,
          doctor: await doctorName(result.appointment.doctorId),
          when: when(result.appointment.startsAt),
          alreadyBookedInThisCall: result.replayed,
        };
      },
    }),

    defineTool({
      name: "reschedule_appointment",
      description: "Moves one of the verified patient's appointments to another free slot of the SAME doctor (startsAt from list_slots).",
      parameters: z.strictObject({
        appointmentId: z.guid(),
        startsAt: instantSchema,
      }),
      execute: async ({ appointmentId, startsAt }) => {
        const current = await ownAppointment(appointmentId);
        let moved;
        try {
          moved = await deps.appointments.reschedule(appointmentId, { startsAt }, actor, { any: false, versions: [current.version] });
        } catch (error) {
          throw asRefusal(error, APPOINTMENT_NOT_FOUND);
        }
        return { rescheduled: true, appointmentId: moved.appointment.id, when: when(moved.appointment.startsAt) };
      },
    }),

    defineTool({
      name: "cancel_appointment",
      description: "Cancels one of the verified patient's appointments. Confirm with the caller first.",
      parameters: z.strictObject({ appointmentId: z.guid() }),
      execute: async ({ appointmentId }) => {
        const current = await ownAppointment(appointmentId);
        try {
          await deps.appointments.cancel(appointmentId, actor, { any: false, versions: [current.version] });
        } catch (error) {
          throw asRefusal(error, APPOINTMENT_NOT_FOUND);
        }
        return { cancelled: true, appointmentId: current.appointment.id, when: when(current.appointment.startsAt) };
      },
    }),

    defineTool({
      name: "transfer_to_human",
      description:
        "Hands the call to a member of staff: when the caller asks for a person, in an emergency (after telling them to call 999), when you cannot help, or when identity checks are locked.",
      parameters: z.strictObject({ reason: z.enum(MODEL_HANDOFF_REASONS) }),
      execute: async ({ reason }) => {
        session.requestHandoff(reason);
        return { transferring: true, message: "Tell the caller you are transferring them to a member of staff now." };
      },
    }),
  ];

  return new ToolRegistry(tools);
}
