import { InMemoryPatientRepository } from "../../src/modules/patients/patient.repository.js";
import { InMemoryCallRepository } from "../../src/modules/telephony/call.repository.js";
import { InMemoryTranscriptRepository } from "../../src/modules/telephony/transcripts/transcript.repository.js";
import { describeTranscriptRepositoryContract, RETENTION_MS, T0 } from "../contracts/transcript-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/transcript-repository.sqlserver.test.ts.
describeTranscriptRepositoryContract("in-memory", {
  create: async () => {
    let now = T0;
    const calls = new InMemoryCallRepository(new InMemoryPatientRepository());
    const transcripts = new InMemoryTranscriptRepository(calls, { retentionMs: RETENTION_MS, now: () => now });
    return { calls, transcripts, setNow: (ms) => (now = ms) };
  },
});
