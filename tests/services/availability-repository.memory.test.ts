import { InMemoryAvailabilityRepository } from "../../src/modules/availability/availability.repository.js";
import { InMemoryDoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import { describeAvailabilityRepositoryContract } from "../contracts/availability-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/availability-repository.sqlserver.test.ts.
describeAvailabilityRepositoryContract("in-memory", {
  create: async () => {
    const doctors = new InMemoryDoctorRepository();
    return { doctors, availability: new InMemoryAvailabilityRepository(doctors) };
  },
});
