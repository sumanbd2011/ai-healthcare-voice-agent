import { InMemoryPatientRepository, InMemoryPhiAccessLogRepository } from "../../src/modules/patients/patient.repository.js";
import { describePatientRepositoryContract } from "../contracts/patient-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/patient-repository.sqlserver.test.ts.
describePatientRepositoryContract("in-memory", {
  create: async () => ({ patients: new InMemoryPatientRepository(), accessLog: new InMemoryPhiAccessLogRepository() }),
});
