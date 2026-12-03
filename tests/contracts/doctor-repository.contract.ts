/**
 * The DoctorRepository CONTRACT: behavior every implementation must have, written once and
 * run against each one (in-memory in `npm test`, SQL Server in `npm run test:integration`).
 * If an implementation passes, the service can use it without knowing which one it is.
 */
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import type { Specialization } from "../../src/modules/doctors/doctor.constants.js";
import type { DoctorEntity } from "../../src/modules/doctors/doctor.entity.js";
import type { DoctorListQuery, DoctorRepository, NewDoctor } from "../../src/modules/doctors/doctor.repository.js";
import { DuplicateKeyError, VersionMismatchError } from "../../src/repositories/repository-errors.js";

export interface DoctorRepositoryContractOptions {
  /** Returns an EMPTY repository. Called before every test. */
  create: () => Promise<DoctorRepository>;
  /** Releases resources (e.g. closes the connection pool) after the whole suite. */
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-F]{16}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";

let counter = 0;
/** A fictional doctor with a unique email and license number per call. */
export function newDoctor(overrides: Partial<NewDoctor> = {}): NewDoctor {
  counter += 1;
  return {
    firstName: "Ana",
    lastName: "Rivera",
    email: `contract.${counter}@clinic.example`,
    phone: "+15550100123",
    specialization: "cardiology",
    licenseNumber: `CT-${String(counter).padStart(6, "0")}`,
    yearsOfExperience: 12,
    isAcceptingNewPatients: true,
    internalNotes: null,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
    ...overrides,
  };
}

const query = (overrides: Partial<DoctorListQuery> = {}): DoctorListQuery => ({
  page: 1,
  pageSize: 100,
  sortBy: "lastName",
  sortOrder: "asc",
  ...overrides,
});

/** The fields a caller wrote, so a stored entity can be compared with its input. */
function writable(entity: DoctorEntity): NewDoctor {
  const { id: _id, version: _version, ...rest } = entity;
  return rest;
}

function rejectsWith<T extends Error>(promise: Promise<unknown>, type: new (...args: never[]) => T, check?: (error: T) => void) {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof type, `expected ${type.name}, got ${String(error)}`);
    check?.(error);
    return true;
  });
}

export function describeDoctorRepositoryContract(name: string, options: DoctorRepositoryContractOptions): void {
  describe(`DoctorRepository contract: ${name}`, { skip: options.skip ?? false }, () => {
    let repo: DoctorRepository;

    beforeEach(async () => {
      repo = await options.create();
    });
    after(async () => {
      await options.close?.();
    });

    describe("create and read", () => {
      it("stores every field and assigns a lowercase GUID id and a 16-hex version", async () => {
        const input = newDoctor({ internalNotes: "Prefers mornings", isAcceptingNewPatients: false, yearsOfExperience: 0 });
        const created = await repo.create(input);
        assert.match(created.id, GUID);
        assert.match(created.version, VERSION);
        assert.deepEqual(writable(created), input);

        const found = await repo.findById(created.id);
        assert.deepEqual(found, created);
      });

      it("keeps null notes and millisecond timestamps exactly", async () => {
        const created = await repo.create(newDoctor({ createdAt: "2026-01-02T03:04:05.678Z", updatedAt: "2026-01-02T03:04:05.679Z" }));
        const found = await repo.findById(created.id);
        assert.equal(found?.internalNotes, null);
        assert.equal(found?.createdAt, "2026-01-02T03:04:05.678Z");
        assert.equal(found?.updatedAt, "2026-01-02T03:04:05.679Z");
      });

      it("findById: undefined for an unknown id, and an uppercase id finds the same record", async () => {
        assert.equal(await repo.findById(UNKNOWN_ID), undefined);
        const created = await repo.create(newDoctor());
        assert.equal((await repo.findById(created.id.toUpperCase()))?.id, created.id);
      });

      it("findByEmail and findByLicenseNumber ignore letter case", async () => {
        const created = await repo.create(newDoctor({ email: "case.test@clinic.example", licenseNumber: "MD-CASE1" }));
        assert.equal((await repo.findByEmail("case.test@clinic.example"))?.id, created.id);
        assert.equal((await repo.findByEmail("CASE.Test@Clinic.Example"))?.id, created.id);
        assert.equal((await repo.findByLicenseNumber("md-case1"))?.id, created.id);
        assert.equal(await repo.findByEmail("nobody@clinic.example"), undefined);
        assert.equal(await repo.findByLicenseNumber("MD-NONE"), undefined);
      });

      it("returned objects are copies: changing one does not change the stored record", async () => {
        const created = await repo.create(newDoctor());
        created.firstName = "Changed";
        assert.equal((await repo.findById(created.id))?.firstName, "Ana");
      });
    });

    describe("unique rules", () => {
      it("a duplicate email (in any letter case) → DuplicateKeyError(email)", async () => {
        await repo.create(newDoctor({ email: "dup@clinic.example" }));
        await rejectsWith(repo.create(newDoctor({ email: "dup@clinic.example" })), DuplicateKeyError, (e) => assert.equal(e.field, "email"));
        await rejectsWith(repo.create(newDoctor({ email: "DUP@clinic.example" })), DuplicateKeyError, (e) => assert.equal(e.field, "email"));
      });

      it("a duplicate license number → DuplicateKeyError(licenseNumber)", async () => {
        await repo.create(newDoctor({ licenseNumber: "MD-DUP01" }));
        await rejectsWith(repo.create(newDoctor({ licenseNumber: "MD-DUP01" })), DuplicateKeyError, (e) =>
          assert.equal(e.field, "licenseNumber"),
        );
      });

      it("updating to another doctor's email is rejected and changes nothing", async () => {
        await repo.create(newDoctor({ email: "taken@clinic.example" }));
        const other = await repo.create(newDoctor());
        await rejectsWith(repo.update(other.id, { email: "taken@clinic.example" }), DuplicateKeyError, (e) => assert.equal(e.field, "email"));
        assert.deepEqual(await repo.findById(other.id), other);
      });

      it("a doctor may keep its own email and license number on update", async () => {
        const created = await repo.create(newDoctor());
        const updated = await repo.update(created.id, { email: created.email, licenseNumber: created.licenseNumber, yearsOfExperience: 13 });
        assert.equal(updated?.yearsOfExperience, 13);
      });

      it("10 parallel creates with one email → exactly 1 succeeds, 9 get DuplicateKeyError", async () => {
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, () => repo.create(newDoctor({ email: "race@clinic.example" }))),
        );
        const succeeded = results.filter((result) => result.status === "fulfilled");
        const rejected = results.filter((result) => result.status === "rejected");
        assert.equal(succeeded.length, 1);
        assert.equal(rejected.length, 9);
        for (const result of rejected) assert.ok(result.reason instanceof DuplicateKeyError, String(result.reason));
      });
    });

    describe("update and delete", () => {
      it("update changes only the given fields and gives a new version", async () => {
        const created = await repo.create(newDoctor());
        const updated = await repo.update(created.id, { yearsOfExperience: 30, updatedAt: "2026-12-02T09:00:00.000Z" });
        assert.ok(updated);
        assert.deepEqual(writable(updated), { ...writable(created), yearsOfExperience: 30, updatedAt: "2026-12-02T09:00:00.000Z" });
        assert.equal(updated.id, created.id);
        assert.match(updated.version, VERSION);
        assert.notEqual(updated.version, created.version);
        assert.deepEqual(await repo.findById(created.id), updated);
      });

      it("update can set and clear nullable notes", async () => {
        const created = await repo.create(newDoctor());
        assert.equal((await repo.update(created.id, { internalNotes: "note" }))?.internalNotes, "note");
        assert.equal((await repo.update(created.id, { internalNotes: null }))?.internalNotes, null);
      });

      it("an update with no fields writes nothing and keeps the version", async () => {
        const created = await repo.create(newDoctor());
        assert.deepEqual(await repo.update(created.id, {}), created);
      });

      it("update and delete of an unknown id → undefined / false", async () => {
        assert.equal(await repo.update(UNKNOWN_ID, { yearsOfExperience: 1 }), undefined);
        assert.equal(await repo.delete(UNKNOWN_ID), false);
      });

      it("delete removes the record: true, then false", async () => {
        const created = await repo.create(newDoctor());
        assert.equal(await repo.delete(created.id), true);
        assert.equal(await repo.findById(created.id), undefined);
        assert.equal(await repo.delete(created.id), false);
      });
    });

    describe("optimistic concurrency (expected versions)", () => {
      it("the current version → the write happens", async () => {
        const created = await repo.create(newDoctor());
        const updated = await repo.update(created.id, { yearsOfExperience: 5 }, [created.version]);
        assert.equal(updated?.yearsOfExperience, 5);
        // Any one of several versions may match (If-Match: "a", "b").
        const again = await repo.update(created.id, { yearsOfExperience: 6 }, ["0000000000000000", updated?.version ?? ""]);
        assert.equal(again?.yearsOfExperience, 6);
        // Versions compare case-insensitively (hex).
        assert.ok(await repo.update(created.id, { yearsOfExperience: 7 }, [again?.version.toLowerCase() ?? ""]));
      });

      it("a stale version → VersionMismatchError and nothing is written", async () => {
        const created = await repo.create(newDoctor());
        const current = await repo.update(created.id, { yearsOfExperience: 20 });
        await rejectsWith(repo.update(created.id, { yearsOfExperience: 69 }, [created.version]), VersionMismatchError);
        assert.deepEqual(await repo.findById(created.id), current);
      });

      it("versions that cannot exist (empty list, not hex) never match", async () => {
        const created = await repo.create(newDoctor());
        await rejectsWith(repo.update(created.id, { yearsOfExperience: 1 }, []), VersionMismatchError);
        await rejectsWith(repo.update(created.id, { yearsOfExperience: 1 }, ["not-a-version"]), VersionMismatchError);
        await rejectsWith(repo.update(created.id, {}, ["not-a-version"]), VersionMismatchError);
        assert.deepEqual(await repo.findById(created.id), created);
      });

      it("a missing record with an expected version is still 'not found', not a mismatch", async () => {
        assert.equal(await repo.update(UNKNOWN_ID, { yearsOfExperience: 1 }, ["0000000000000001"]), undefined);
        assert.equal(await repo.delete(UNKNOWN_ID, ["0000000000000001"]), false);
        assert.equal(await repo.delete(UNKNOWN_ID, []), false);
      });

      it("delete with a stale version → VersionMismatchError and the record stays", async () => {
        const created = await repo.create(newDoctor());
        const current = await repo.update(created.id, { yearsOfExperience: 2 });
        await rejectsWith(repo.delete(created.id, [created.version]), VersionMismatchError);
        assert.ok(await repo.findById(created.id));
        assert.equal(await repo.delete(created.id, [current?.version ?? ""]), true);
      });

      it("10 parallel updates with the same expected version → exactly 1 wins, 9 get VersionMismatchError", async () => {
        const created = await repo.create(newDoctor());
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) => repo.update(created.id, { yearsOfExperience: index + 1 }, [created.version])),
        );
        const winners = results.filter((result) => result.status === "fulfilled");
        const losers = results.filter((result) => result.status === "rejected");
        assert.equal(winners.length, 1);
        assert.equal(losers.length, 9);
        for (const result of losers) assert.ok(result.reason instanceof VersionMismatchError, String(result.reason));
        const winner = winners[0];
        assert.ok(winner?.status === "fulfilled" && winner.value !== undefined);
        assert.deepEqual(await repo.findById(created.id), winner.value);
      });
    });

    describe("findPage: filter, search, sort, paging", () => {
      // Plain ASCII names so every collation (Intl in memory, SQL Server's _CI_AS) agrees on the order.
      const PEOPLE: ReadonlyArray<[string, string, Specialization, number, string]> = [
        ["Alice", "Brown", "cardiology", 10, "2026-01-01T00:00:00.000Z"],
        ["Bruno", "Adams", "pediatrics", 3, "2026-01-02T00:00:00.000Z"],
        ["Carla", "Diaz", "cardiology", 25, "2026-01-03T00:00:00.000Z"],
        ["Dmitri", "Clark", "neurology", 7, "2026-01-04T00:00:00.000Z"],
        ["Erin", "Evans", "dermatology", 15, "2026-01-05T00:00:00.000Z"],
      ];

      async function seedPeople(): Promise<DoctorEntity[]> {
        const created: DoctorEntity[] = [];
        for (const [firstName, lastName, specialization, yearsOfExperience, createdAt] of PEOPLE) {
          created.push(
            await repo.create(
              newDoctor({
                firstName,
                lastName,
                specialization,
                yearsOfExperience,
                createdAt,
                updatedAt: createdAt,
                email: `${firstName}.${lastName}@clinic.example`.toLowerCase(),
              }),
            ),
          );
        }
        return created;
      }

      const lastNames = (items: readonly DoctorEntity[]) => items.map((doctor) => doctor.lastName);

      it("an empty repository returns an empty page with a zero total", async () => {
        assert.deepEqual(await repo.findPage(query()), { items: [], totalRecords: 0 });
      });

      it("sorts by every allowed field in both directions", async () => {
        await seedPeople();
        const expectations: Array<[DoctorListQuery["sortBy"], string[]]> = [
          ["lastName", ["Adams", "Brown", "Clark", "Diaz", "Evans"]],
          ["firstName", ["Brown", "Adams", "Diaz", "Clark", "Evans"]],
          ["yearsOfExperience", ["Adams", "Clark", "Brown", "Evans", "Diaz"]],
          ["createdAt", ["Brown", "Adams", "Diaz", "Clark", "Evans"]],
        ];
        for (const [sortBy, ascending] of expectations) {
          assert.deepEqual(lastNames((await repo.findPage(query({ sortBy }))).items), ascending, `${sortBy} asc`);
          assert.deepEqual(lastNames((await repo.findPage(query({ sortBy, sortOrder: "desc" }))).items), [...ascending].reverse(), `${sortBy} desc`);
        }
        const bySpecialization = (await repo.findPage(query({ sortBy: "specialization" }))).items.map((d) => d.specialization);
        assert.deepEqual(bySpecialization, ["cardiology", "cardiology", "dermatology", "neurology", "pediatrics"]);
      });

      it("filters by specialization and reports the filtered total", async () => {
        await seedPeople();
        const page = await repo.findPage(query({ specialization: "cardiology" }));
        assert.equal(page.totalRecords, 2);
        assert.deepEqual(lastNames(page.items), ["Brown", "Diaz"]);
      });

      it("searches first name, last name and email, case-insensitively", async () => {
        await seedPeople();
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "ALI" }))).items), ["Brown"]);
        // "AR": Carla (first name), Clark (last name); also in their emails.
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "AR" }))).items), ["Clark", "Diaz"]);
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "dmitri.clark@" }))).items), ["Clark"]);
        assert.equal((await repo.findPage(query({ search: "zzz" }))).totalRecords, 0);
        const combined = await repo.findPage(query({ search: "a", specialization: "cardiology" }));
        assert.deepEqual(lastNames(combined.items), ["Brown", "Diaz"]);
      });

      it("search treats %, _ and [ as plain characters, not wildcards", async () => {
        await repo.create(newDoctor({ lastName: "Fifty%Off" }));
        await repo.create(newDoctor({ lastName: "Under_Score" }));
        await repo.create(newDoctor({ lastName: "Bracket[A]" }));
        await repo.create(newDoctor({ lastName: "UnderXScore" }));
        await repo.create(newDoctor({ lastName: "BracketA" }));
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "%" }))).items), ["Fifty%Off"]);
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "under_" }))).items), ["Under_Score"]);
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "[a]" }))).items), ["Bracket[A]"]);
        assert.deepEqual(lastNames((await repo.findPage(query({ search: "[" }))).items), ["Bracket[A]"]);
        assert.equal((await repo.findPage(query({ search: "'; DROP TABLE dbo.Doctors;--" }))).totalRecords, 0);
      });

      it("pages are stable even when many rows share the sort value (no duplicates, nothing skipped)", async () => {
        const created: DoctorEntity[] = [];
        for (let index = 0; index < 7; index += 1) created.push(await repo.create(newDoctor({ lastName: "Same" })));
        const seen: string[] = [];
        for (const page of [1, 2, 3, 4]) {
          const result = await repo.findPage(query({ page, pageSize: 2 }));
          assert.equal(result.totalRecords, 7);
          assert.equal(result.items.length, page === 4 ? 1 : 2);
          seen.push(...result.items.map((doctor) => doctor.id));
        }
        assert.equal(new Set(seen).size, 7, "no row appears on two pages");
        assert.deepEqual([...seen].sort(), created.map((doctor) => doctor.id).sort());
        // The same query twice gives the same order.
        const again = await repo.findPage(query({ page: 2, pageSize: 2 }));
        assert.deepEqual(again.items.map((doctor) => doctor.id), seen.slice(2, 4));
      });

      it("a page beyond the end is empty but keeps the total", async () => {
        await seedPeople();
        assert.deepEqual(await repo.findPage(query({ page: 3, pageSize: 3 })), { items: [], totalRecords: 5 });
        const last = await repo.findPage(query({ page: 2, pageSize: 3 }));
        assert.deepEqual(lastNames(last.items), ["Diaz", "Evans"]);
      });
    });
  });
}
