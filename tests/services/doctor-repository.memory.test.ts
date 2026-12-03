import { InMemoryDoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import { describeDoctorRepositoryContract } from "../contracts/doctor-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/doctor-repository.sqlserver.test.ts.
describeDoctorRepositoryContract("InMemoryDoctorRepository", {
  create: async () => new InMemoryDoctorRepository(),
});
