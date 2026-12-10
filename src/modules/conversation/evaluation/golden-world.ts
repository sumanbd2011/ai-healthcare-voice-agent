/**
 * The small, FICTIONAL clinic every golden conversation runs in (step 6.5): two doctors with
 * Monday/Tuesday hours, two patients, one booked appointment, and a fixed clock, so the same
 * conversation means the same thing every time, for every provider. In memory only.
 */
import { InMemoryAppointmentRepository } from "../../appointments/appointment.repository.js";
import { InMemoryAvailabilityRepository } from "../../availability/availability.repository.js";
import { InMemoryDoctorRepository } from "../../doctors/doctor.repository.js";
import { InMemoryPatientRepository } from "../../patients/patient.repository.js";
import { createReceptionistToolDeps } from "../receptionist/receptionist.factory.js";
import type { ReceptionistToolDeps } from "../receptionist/receptionist-tools.js";

export const GOLDEN_CLINIC_NAME = "Riverside Clinic";
export const GOLDEN_TIME_ZONE = "Asia/Dhaka";
/** "Now" in every golden conversation: Monday 7 January 2030, 09:00 in Dhaka. */
export const GOLDEN_NOW = new Date("2030-01-07T03:00:00.000Z");

/** Fictional people (555-01xx numbers). The callers in the cases say these details. */
export const GOLDEN_PEOPLE = {
  ana: { firstName: "Ana", lastName: "Rivera", dateOfBirth: "1985-03-05", phone: "+15550100123" },
  carl: { firstName: "Carl", lastName: "Mendez", dateOfBirth: "1970-01-01", phone: "+15550100777" },
} as const;

/** Ana's appointment that exists before any call: Dr Faruk, Tuesday 8 January 2030 at 11:00 (clinic time). */
export const GOLDEN_EXISTING_STARTS_AT = "2030-01-08T05:00:00.000Z";

const CREATED_AT = "2029-12-01T08:00:00.000Z";

export interface GoldenWorld {
  tools: ReceptionistToolDeps;
  appointmentRepository: InMemoryAppointmentRepository;
  doctors: { hossain: string; faruk: string };
  patients: { ana: string; carl: string };
  /** Ana's appointment with Dr Faruk. */
  existingAppointmentId: string;
}

export async function createGoldenWorld(): Promise<GoldenWorld> {
  const doctorRepository = new InMemoryDoctorRepository();
  const patientRepository = new InMemoryPatientRepository();
  const availabilityRepository = new InMemoryAvailabilityRepository(doctorRepository);
  const appointmentRepository = new InMemoryAppointmentRepository(doctorRepository, patientRepository);

  const doctor = (firstName: string, lastName: string, specialization: "family-medicine" | "dermatology", license: string) =>
    doctorRepository.create({
      firstName,
      lastName,
      email: `${firstName}.${lastName}@golden.example`.toLowerCase(),
      phone: "+15550100900",
      specialization,
      licenseNumber: license,
      yearsOfExperience: 10,
      isAcceptingNewPatients: true,
      internalNotes: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
    });
  const hossain = await doctor("Nadia", "Hossain", "family-medicine", "GL-000001");
  const faruk = await doctor("Omar", "Faruk", "dermatology", "GL-000002");
  for (const id of [hossain.id, faruk.id]) {
    await availabilityRepository.saveSchedule(id, {
      slotMinutes: 30,
      weeklyHours: [
        { day: "monday", start: "09:00", end: "13:00" },
        { day: "tuesday", start: "09:00", end: "13:00" },
      ],
      updatedAt: CREATED_AT,
    });
  }

  const patient = (person: (typeof GOLDEN_PEOPLE)[keyof typeof GOLDEN_PEOPLE]) =>
    patientRepository.create({ ...person, email: null, preferredLanguage: "en", userId: null, createdAt: CREATED_AT, updatedAt: CREATED_AT });
  const ana = await patient(GOLDEN_PEOPLE.ana);
  const carl = await patient(GOLDEN_PEOPLE.carl);

  const existing = await appointmentRepository.book({
    doctorId: faruk.id,
    patientId: ana.id,
    startsAt: GOLDEN_EXISTING_STARTS_AT,
    endsAt: "2030-01-08T05:30:00.000Z",
    reason: null,
    createdBy: "golden-setup",
    idempotencyKey: "golden-setup-1",
    requestHash: "0".repeat(64),
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  });
  if (existing === undefined) throw new Error("The golden world could not book its appointment");

  return {
    tools: createReceptionistToolDeps(
      { clinic: { timeZone: GOLDEN_TIME_ZONE }, agent: { clinicName: GOLDEN_CLINIC_NAME } },
      { doctorRepository, availabilityRepository, appointmentRepository, patientRepository },
      () => GOLDEN_NOW,
    ),
    appointmentRepository,
    doctors: { hossain: hossain.id, faruk: faruk.id },
    patients: { ana: ana.id, carl: carl.id },
    existingAppointmentId: existing.id,
  };
}
