import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import { InMemoryCallRepository } from "../../src/modules/telephony/call.repository.js";
import { describeCallRepositoryContract } from "../contracts/call-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/call-repository.sqlserver.test.ts.
describeCallRepositoryContract("in-memory", {
  create: async () => {
    const patients = new InMemoryPatientRepository();
    return { patients, calls: new InMemoryCallRepository(patients) };
  },
});
