import type { AppDependencies } from "../../../dependencies.js";
import type { AppConfig } from "../../../interfaces/app-config.interface.js";
import { AppointmentService } from "../../appointments/appointment.service.js";
import { DoctorService } from "../../doctors/doctor.service.js";
import type { ReceptionistToolDeps } from "./receptionist-tools.js";

/** The receptionist tools' services, built over the app's repositories (the same rules as the REST API). */
export function createReceptionistToolDeps(
  config: Pick<AppConfig, "clinic" | "agent">,
  deps: Pick<AppDependencies, "doctorRepository" | "availabilityRepository" | "appointmentRepository" | "patientRepository">,
  now: () => Date = () => new Date(),
): ReceptionistToolDeps {
  return {
    doctors: new DoctorService(deps.doctorRepository, now),
    appointments: new AppointmentService({
      appointments: deps.appointmentRepository,
      availability: deps.availabilityRepository,
      doctors: deps.doctorRepository,
      patients: deps.patientRepository,
      timeZone: config.clinic.timeZone,
      now,
    }),
    patients: deps.patientRepository,
    clinicName: config.agent.clinicName,
    timeZone: config.clinic.timeZone,
    now,
  };
}
