/**
 * The patient repositories' CONTRACT (patients + PHI access log), run against every implementation:
 * in-memory in `npm test`, SQL Server in `npm run test:integration`. All data is fictional.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import type { PatientEntity } from "../../src/modules/patients/patient.entity.js";
import type {
  NewPatient,
  PatientListQuery,
  PatientRepository,
  PhiAccessLogRepository,
} from "../../src/modules/patients/patient.repository.js";
import { DuplicateKeyError, VersionMismatchError } from "../../src/repositories/repository-errors.js";

export interface PatientRepositories {
  patients: PatientRepository;
  accessLog: PhiAccessLogRepository;
}

export interface PatientRepositoryContractOptions {
  /** Returns EMPTY repositories. Called at the start of every test. */
  create: () => Promise<PatientRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const mrnNumber = (mrn: string) => Number(mrn.slice(4));

let second = 0;
function newPatient(overrides: Partial<NewPatient> = {}): NewPatient {
  second += 1;
  const at = new Date(Date.UTC(2026, 11, 3, 8, 0, second)).toISOString();
  return {
    firstName: "Rahim",
    lastName: "Uddin",
    dateOfBirth: "1985-04-12",
    phone: "+8801711000111",
    email: "rahim@example.com",
    preferredLanguage: "bn",
    userId: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

const query = (overrides: Partial<PatientListQuery> = {}): PatientListQuery => ({
  page: 1,
  pageSize: 50,
  sortBy: "lastName",
  sortOrder: "asc",
  ...overrides,
});

const names = (patients: readonly PatientEntity[]) => patients.map((patient) => `${patient.firstName} ${patient.lastName}`);

export function describePatientRepositoryContract(name: string, { create, close, skip = false }: PatientRepositoryContractOptions): void {
  describe(`PatientRepository contract: ${name}`, { skip }, () => {
    if (close !== undefined) after(close);

    it("create assigns a lowercase GUID, an MRN and a version, and stores every field exactly", async () => {
      const { patients } = await create();
      const input = newPatient({ email: null, userId: "pt-rahim", dateOfBirth: "2000-02-29" });
      const created = await patients.create(input);
      assert.match(created.id, GUID);
      assert.match(created.mrn, /^MRN-\d{6,}$/);
      assert.match(created.version, /^[0-9A-F]{16}$/);
      const { id: _id, mrn: _mrn, version: _version, ...stored } = created;
      assert.deepEqual(stored, input);
      assert.deepEqual(await patients.findById(created.id), created);
      assert.deepEqual(await patients.findById(created.id.toUpperCase()), created, "GUIDs compare case-insensitively");
      assert.equal(await patients.findById(UNKNOWN_ID), undefined);
      assert.equal(await patients.findById("not-a-guid"), undefined);
    });

    it("MRNs are unique and increasing, also under 10 parallel creates", async () => {
      const { patients } = await create();
      const first = await patients.create(newPatient());
      const second = await patients.create(newPatient());
      assert.ok(mrnNumber(second.mrn) > mrnNumber(first.mrn));
      const parallel = await Promise.all(Array.from({ length: 10 }, () => patients.create(newPatient())));
      const mrns = new Set([first, second, ...parallel].map((patient) => patient.mrn));
      assert.equal(mrns.size, 12);
      assert.ok(parallel.every((patient) => mrnNumber(patient.mrn) > mrnNumber(second.mrn)));
    });

    it("links at most one record per login (case-sensitive); records without a login are unlimited", async () => {
      const { patients } = await create();
      await patients.create(newPatient({ userId: null }));
      await patients.create(newPatient({ userId: null }));
      const linked = await patients.create(newPatient({ userId: "pt-ana" }));
      await assert.rejects(patients.create(newPatient({ userId: "pt-ana" })), (error) => error instanceof DuplicateKeyError && error.field === "userId");
      const other = await patients.create(newPatient({ userId: "PT-ANA" }));
      await assert.rejects(patients.update(other.id, { userId: "pt-ana" }), (error) => error instanceof DuplicateKeyError && error.field === "userId");
      assert.equal((await patients.findByUserId("pt-ana"))?.id, linked.id);
      assert.equal((await patients.findByUserId("PT-ANA"))?.id, other.id);
      assert.equal(await patients.findByUserId("nobody"), undefined);
    });

    it("findByPhone returns the whole family on one number, by last name, first name; limited", async () => {
      const { patients } = await create();
      const family = "+8801711999000";
      await patients.create(newPatient({ firstName: "Karim", lastName: "Hossain", phone: family }));
      await patients.create(newPatient({ firstName: "Amina", lastName: "Hossain", phone: family }));
      await patients.create(newPatient({ firstName: "Zara", lastName: "Ahmed", phone: family }));
      await patients.create(newPatient({ firstName: "Other", lastName: "Person", phone: "+8801711999001" }));
      assert.deepEqual(names(await patients.findByPhone(family, 20)), ["Zara Ahmed", "Amina Hossain", "Karim Hossain"]);
      assert.deepEqual(names(await patients.findByPhone(family, 2)), ["Zara Ahmed", "Amina Hossain"]);
      assert.deepEqual(await patients.findByPhone("+15550000000", 20), []);
    });

    it("search: name contains (case-insensitive, wildcards literal), exact MRN (any case), exact phone", async () => {
      const { patients } = await create();
      const ana = await patients.create(newPatient({ firstName: "Ana", lastName: "Rivera", phone: "+15550100001" }));
      await patients.create(newPatient({ firstName: "Banani", lastName: "Das", phone: "+15550100002" }));
      await patients.create(newPatient({ firstName: "Per%cent", lastName: "Under_score", phone: "+15550100003" }));

      assert.deepEqual(names((await patients.findPage(query({ search: "ANA" }))).items), ["Banani Das", "Ana Rivera"]);
      assert.deepEqual(names((await patients.findPage(query({ search: "%" }))).items), ["Per%cent Under_score"]);
      assert.deepEqual(names((await patients.findPage(query({ search: "a_" }))).items), [], "_ is not a wildcard");
      assert.deepEqual((await patients.findPage(query({ search: ana.mrn.toLowerCase() }))).items.map((p) => p.id), [ana.id]);
      assert.deepEqual((await patients.findPage(query({ search: "+15550100001" }))).items.map((p) => p.id), [ana.id]);
      assert.equal((await patients.findPage(query({ search: "+1555010000" }))).totalRecords, 0, "phone search is exact");
    });

    it("sorts by every field in both directions and pages stably through ties", async () => {
      const { patients } = await create();
      for (const lastName of ["Khan", "Ahmed", "Khan", "Das", "Khan"]) await patients.create(newPatient({ lastName }));
      const asc = (await patients.findPage(query({ sortBy: "lastName" }))).items.map((p) => p.lastName);
      assert.deepEqual(asc, ["Ahmed", "Das", "Khan", "Khan", "Khan"]);
      const byMrnDesc = (await patients.findPage(query({ sortBy: "mrn", sortOrder: "desc" }))).items.map((p) => mrnNumber(p.mrn));
      assert.deepEqual(byMrnDesc, [...byMrnDesc].sort((a, b) => b - a));
      const byCreated = (await patients.findPage(query({ sortBy: "createdAt" }))).items.map((p) => p.createdAt);
      assert.deepEqual(byCreated, [...byCreated].sort());

      const seen: string[] = [];
      for (let page = 1; page <= 3; page += 1) {
        const result = await patients.findPage(query({ sortBy: "lastName", page, pageSize: 2 }));
        assert.equal(result.totalRecords, 5);
        seen.push(...result.items.map((p) => p.id));
      }
      assert.equal(new Set(seen).size, 5, "no duplicates or gaps across pages");
    });

    it("update changes only the given fields and the version; the MRN never changes", async () => {
      const { patients } = await create();
      const created = await patients.create(newPatient());
      const updated = await patients.update(created.id, { phone: "+8801811000222", email: null, preferredLanguage: "en" });
      assert.ok(updated);
      assert.equal(updated.phone, "+8801811000222");
      assert.equal(updated.email, null);
      assert.equal(updated.firstName, created.firstName);
      assert.equal(updated.mrn, created.mrn);
      assert.notEqual(updated.version, created.version);
      assert.equal(await patients.update(UNKNOWN_ID, { firstName: "X" }), undefined);
    });

    it("If-Match versions: current → written; stale → VersionMismatchError and nothing changes", async () => {
      const { patients } = await create();
      const created = await patients.create(newPatient());
      const updated = await patients.update(created.id, { firstName: "Rahima" }, [created.version]);
      assert.ok(updated);
      await assert.rejects(patients.update(created.id, { firstName: "Stale" }, [created.version]), VersionMismatchError);
      await assert.rejects(patients.delete(created.id, [created.version]), VersionMismatchError);
      assert.equal((await patients.findById(created.id))?.firstName, "Rahima");
      assert.equal(await patients.delete(created.id, [updated.version]), true);
      assert.equal(await patients.delete(created.id), false);
      assert.equal(await patients.update(created.id, { firstName: "Gone" }, [updated.version]), undefined);
    });

    it("access log: records who revealed which field, newest first, per patient, never a value", async () => {
      const { patients, accessLog } = await create();
      const patient = await patients.create(newPatient());
      const base = { patientId: patient.id, action: "reveal" as const, requestId: "req-1" };
      const first = await accessLog.record({ ...base, field: "phone", actorId: "staff-1", actorRoles: ["staff"], accessedAt: "2026-12-03T09:00:00.000Z" });
      await accessLog.record({ ...base, field: "dateOfBirth", actorId: "admin-1", actorRoles: ["staff", "admin"], accessedAt: "2026-12-03T09:05:00.000Z" });
      await accessLog.record({ ...base, patientId: UNKNOWN_ID, field: "email", actorId: "staff-1", actorRoles: ["staff"], accessedAt: "2026-12-03T09:06:00.000Z" });
      assert.ok(Number.isInteger(first.id));
      assert.deepEqual(Object.keys(first).sort(), ["accessedAt", "action", "actorId", "actorRoles", "field", "id", "patientId", "requestId"]);

      const page = await accessLog.findPageForPatient(patient.id.toUpperCase(), { page: 1, pageSize: 10 });
      assert.equal(page.totalRecords, 2);
      assert.deepEqual(
        page.items.map(({ field, actorId, actorRoles, accessedAt, patientId, requestId }) => ({ field, actorId, actorRoles, accessedAt, patientId, requestId })),
        [
          { field: "dateOfBirth", actorId: "admin-1", actorRoles: ["staff", "admin"], accessedAt: "2026-12-03T09:05:00.000Z", patientId: patient.id, requestId: "req-1" },
          { field: "phone", actorId: "staff-1", actorRoles: ["staff"], accessedAt: "2026-12-03T09:00:00.000Z", patientId: patient.id, requestId: "req-1" },
        ],
      );
      assert.equal((await accessLog.findPageForPatient(patient.id, { page: 2, pageSize: 1 })).items[0]?.field, "phone");

      await patients.delete(patient.id);
      assert.equal((await accessLog.findPageForPatient(patient.id, { page: 1, pageSize: 10 })).totalRecords, 2, "the audit trail outlives the record");
    });

    it("access log: pages are stable when entries share accessedAt (no duplicates, nothing skipped)", async () => {
      const { patients, accessLog } = await create();
      const patient = await patients.create(newPatient());
      const accessedAt = "2026-12-03T10:00:00.000Z";
      const ids: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        const entry = await accessLog.record({ patientId: patient.id, action: "reveal", requestId: null, field: "phone", actorId: "staff-1", actorRoles: ["staff"], accessedAt });
        ids.push(entry.id);
      }
      const seen: number[] = [];
      for (const page of [1, 2, 3]) seen.push(...(await accessLog.findPageForPatient(patient.id, { page, pageSize: 2 })).items.map((entry) => entry.id));
      assert.deepEqual(seen, [...ids].sort((a, b) => b - a), "ties fall back to id DESC: every entry exactly once, newest first");
    });
  });
}
