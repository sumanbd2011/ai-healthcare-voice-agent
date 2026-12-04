import { InMemoryAppointmentRepository } from "../../src/modules/appointments/appointment.repository.js";
import { InMemoryDoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import { describeAppointmentRepositoryContract } from "../contracts/appointment-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/appointment-repository.sqlserver.test.ts.
describeAppointmentRepositoryContract("in-memory", {
  create: async () => {
    const doctors = new InMemoryDoctorRepository();
    const patients = new InMemoryPatientRepository();
    return { doctors, patients, appointments: new InMemoryAppointmentRepository(doctors, patients) };
  },
});
