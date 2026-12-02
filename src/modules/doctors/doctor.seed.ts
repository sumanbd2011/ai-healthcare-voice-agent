import type { Specialization } from "./doctor.constants.js";
import type { DoctorRepository } from "./doctor.repository.js";

/** Fictional sample doctors for local development. Not real people; never loaded in production. */
const SAMPLE_DOCTORS: ReadonlyArray<[string, string, Specialization, number, boolean]> = [
  ["Ana", "Rivera", "cardiology", 12, true],
  ["Ben", "Okafor", "pediatrics", 8, true],
  ["Chen", "Liu", "neurology", 15, false],
  ["Dana", "Kowalski", "family-medicine", 5, true],
  ["Elif", "Demir", "dermatology", 10, true],
  ["Farah", "Haddad", "psychiatry", 20, false],
  ["Gustavo", "Pereira", "orthopedics", 7, true],
  ["Hana", "Sato", "general-practice", 3, true],
  ["Isaac", "Mensah", "cardiology", 25, true],
  ["Julia", "Novak", "pediatrics", 14, false],
];

export async function seedDoctors(repository: DoctorRepository): Promise<number> {
  const timestamp = new Date().toISOString();
  for (const [index, [firstName, lastName, specialization, yearsOfExperience, isAcceptingNewPatients]] of SAMPLE_DOCTORS.entries()) {
    await repository.create({
      firstName,
      lastName,
      email: `${firstName}.${lastName}@clinic.example`.toLowerCase(),
      phone: `+1555010${String(index).padStart(4, "0")}`,
      specialization,
      licenseNumber: `MD-${10000 + index}`,
      yearsOfExperience,
      isAcceptingNewPatients,
      internalNotes: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
  return SAMPLE_DOCTORS.length;
}
