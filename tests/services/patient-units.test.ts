import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatMrn, MRN_PATTERN } from "../../src/modules/patients/patient.constants.js";
import { maskDateOfBirth, maskEmail, maskPhone } from "../../src/modules/patients/patient.masking.js";
import { classifyPatientSearch } from "../../src/modules/patients/patient.repository.js";
import { REDACTED, redactSensitive } from "../../src/utils/redact.js";

describe("PHI masking", () => {
  it("phone keeps the + and the last 4 digits", () => {
    assert.equal(maskPhone("+15550100123"), "+*******0123");
    assert.equal(maskPhone("+8801711000111"), "+*********0111");
    assert.equal(maskPhone("+123"), "+***");
  });

  it("email keeps the first character and the domain", () => {
    assert.equal(maskEmail("ana.p@example.com"), "a***@example.com");
    assert.equal(maskEmail("x@clinic.example"), "x***@clinic.example");
    assert.equal(maskEmail("not-an-email"), "***");
  });

  it("date of birth keeps only the year", () => {
    assert.equal(maskDateOfBirth("1985-04-12"), "1985-**-**");
  });
});

describe("Patient search and MRN helpers", () => {
  it("classifies a search as MRN (any case), E.164 phone, or name", () => {
    assert.deepEqual(classifyPatientSearch("mrn-000042"), { kind: "mrn", value: "MRN-000042" });
    assert.deepEqual(classifyPatientSearch("+8801711000111"), { kind: "phone", value: "+8801711000111" });
    assert.deepEqual(classifyPatientSearch("Rahim"), { kind: "name", value: "Rahim" });
    assert.deepEqual(classifyPatientSearch("01711000111"), { kind: "name", value: "01711000111" });
  });

  it("formats MRNs like SQL Server's FORMAT(n, 'D6')", () => {
    assert.equal(formatMrn(1), "MRN-000001");
    assert.equal(formatMrn(1_234_567), "MRN-1234567");
    assert.match(formatMrn(42), MRN_PATTERN);
  });
});

describe("Log redaction of PHI keys", () => {
  it("redacts patient-data keys at any depth but keeps IDs and field NAMES", () => {
    assert.deepEqual(
      redactSensitive({
        patientId: "p-1",
        field: "phone",
        fields: ["phone", "email"],
        firstName: "Rahim",
        last_name: "Uddin",
        dateOfBirth: "1985-04-12",
        dob: "1985-04-12",
        phone: "+8801711000111",
        phoneNumber: "+8801711000111",
        email: "r@example.com",
        mrn: "MRN-000001",
        homeAddress: "Road 1",
        nested: { patient: { fullName: "Rahim Uddin", text: "message body" } },
      }),
      {
        patientId: "p-1",
        field: "phone",
        fields: ["phone", "email"],
        firstName: REDACTED,
        last_name: REDACTED,
        dateOfBirth: REDACTED,
        dob: REDACTED,
        phone: REDACTED,
        phoneNumber: REDACTED,
        email: REDACTED,
        mrn: REDACTED,
        homeAddress: REDACTED,
        nested: { patient: { fullName: REDACTED, text: REDACTED } },
      },
    );
  });
});
