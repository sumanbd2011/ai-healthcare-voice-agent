/**
 * The availability repository's CONTRACT, run against every implementation: in-memory in
 * `npm test`, SQL Server in `npm run test:integration`. All data is fictional.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import type { AvailabilityRepository, NewTimeOff } from "../../src/modules/availability/availability.repository.js";
import type { DoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import { RangeOverlapError, VersionMismatchError } from "../../src/repositories/repository-errors.js";
import type { WritePrecondition } from "../../src/utils/conditional-request.js";
import { newDoctor } from "./doctor-repository.contract.js";

export interface AvailabilityRepositories {
  doctors: DoctorRepository;
  availability: AvailabilityRepository;
}

export interface AvailabilityRepositoryContractOptions {
  /** Returns EMPTY repositories (no doctors). Called at the start of every test. */
  create: () => Promise<AvailabilityRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-F]{16}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const SAVED_AT = "2026-12-03T09:00:00.000Z";
const versions = (...list: string[]): WritePrecondition => ({ kind: "versions", versions: list });

function timeOff(doctorId: string, startsAt: string, endsAt: string, overrides: Partial<NewTimeOff> = {}): NewTimeOff {
  return { doctorId, startsAt, endsAt, reason: null, createdBy: "staff-1", createdAt: SAVED_AT, ...overrides };
}

const ranges = (entries: readonly { startsAt: string; endsAt: string }[]) => entries.map((entry) => `${entry.startsAt}/${entry.endsAt}`);

export function describeAvailabilityRepositoryContract(name: string, options: AvailabilityRepositoryContractOptions): void {
  describe(`AvailabilityRepository contract: ${name}`, { skip: options.skip ?? false }, () => {
    if (options.close !== undefined) after(options.close);

    async function withDoctor() {
      const repos = await options.create();
      const doctor = await repos.doctors.create(newDoctor());
      return { ...repos, doctorId: doctor.id };
    }

    describe("schedule", () => {
      it("has no schedule until one is saved", async () => {
        const { availability, doctorId } = await withDoctor();
        assert.equal(await availability.findSchedule(doctorId), undefined);
        assert.equal(await availability.findSchedule(UNKNOWN_ID), undefined);
      });

      it("saves and reads back the whole schedule, hours sorted by day then start", async () => {
        const { availability, doctorId } = await withDoctor();
        const saved = await availability.saveSchedule(doctorId, {
          slotMinutes: 20,
          weeklyHours: [
            { day: "wednesday", start: "14:00", end: "18:00" },
            { day: "monday", start: "09:00", end: "12:30" },
            { day: "wednesday", start: "08:05", end: "12:00" },
          ],
          updatedAt: SAVED_AT,
        });
        assert.ok(saved);
        const expectedHours = [
          { day: "monday", start: "09:00", end: "12:30" },
          { day: "wednesday", start: "08:05", end: "12:00" },
          { day: "wednesday", start: "14:00", end: "18:00" },
        ];
        assert.equal(saved.doctorId, doctorId);
        assert.equal(saved.slotMinutes, 20);
        assert.deepEqual(saved.weeklyHours, expectedHours);
        assert.equal(saved.updatedAt, SAVED_AT);
        assert.match(saved.version, VERSION);
        assert.deepEqual(await availability.findSchedule(doctorId), saved);
        // GUIDs are found case-insensitively.
        assert.deepEqual(await availability.findSchedule(doctorId.toUpperCase()), saved);
      });

      it("replaces the hours on every save (PUT semantics) and changes the version", async () => {
        const { availability, doctorId } = await withDoctor();
        const first = await availability.saveSchedule(doctorId, {
          slotMinutes: 15,
          weeklyHours: [{ day: "monday", start: "09:00", end: "17:00" }],
          updatedAt: SAVED_AT,
        });
        const second = await availability.saveSchedule(doctorId, {
          slotMinutes: 30,
          weeklyHours: [{ day: "friday", start: "10:00", end: "11:00" }],
          updatedAt: "2026-12-03T10:00:00.000Z",
        });
        assert.ok(first && second);
        assert.notEqual(second.version, first.version);
        assert.deepEqual(second.weeklyHours, [{ day: "friday", start: "10:00", end: "11:00" }]);
        const cleared = await availability.saveSchedule(doctorId, { slotMinutes: 30, weeklyHours: [], updatedAt: SAVED_AT });
        assert.deepEqual(cleared?.weeklyHours, []);
        assert.deepEqual((await availability.findSchedule(doctorId))?.weeklyHours, []);
      });

      it("checks expected versions: current → saved; stale or no schedule yet → VersionMismatchError, nothing written", async () => {
        const { availability, doctorId } = await withDoctor();
        const schedule = { slotMinutes: 15 as const, weeklyHours: [{ day: "monday" as const, start: "09:00", end: "17:00" }], updatedAt: SAVED_AT };
        await assert.rejects(availability.saveSchedule(doctorId, schedule, versions("0000000000000001")), VersionMismatchError);
        assert.equal(await availability.findSchedule(doctorId), undefined);

        const first = await availability.saveSchedule(doctorId, schedule);
        assert.ok(first);
        const second = await availability.saveSchedule(doctorId, { ...schedule, slotMinutes: 30 }, versions(first.version.toLowerCase()));
        assert.ok(second);
        await assert.rejects(availability.saveSchedule(doctorId, { ...schedule, slotMinutes: 60 }, versions(first.version)), VersionMismatchError);
        assert.equal((await availability.findSchedule(doctorId))?.slotMinutes, 30);
        // Garbage tokens never match.
        await assert.rejects(availability.saveSchedule(doctorId, schedule, versions("not-a-version")), VersionMismatchError);
      });

      it("If-Match: * (exists) needs a saved schedule; If-None-Match: * (absent) only creates the first one", async () => {
        const { availability, doctorId } = await withDoctor();
        const schedule = { slotMinutes: 15 as const, weeklyHours: [{ day: "monday" as const, start: "09:00", end: "12:00" }], updatedAt: SAVED_AT };
        await assert.rejects(availability.saveSchedule(doctorId, schedule, { kind: "exists" }), VersionMismatchError);
        assert.equal(await availability.findSchedule(doctorId), undefined);

        const created = await availability.saveSchedule(doctorId, schedule, { kind: "absent" });
        assert.equal(created?.slotMinutes, 15);
        await assert.rejects(availability.saveSchedule(doctorId, { ...schedule, slotMinutes: 30 }, { kind: "absent" }), VersionMismatchError);
        assert.equal((await availability.findSchedule(doctorId))?.slotMinutes, 15, "the losing create wrote nothing");
        assert.equal((await availability.saveSchedule(doctorId, { ...schedule, slotMinutes: 60 }, { kind: "exists" }))?.slotMinutes, 60);
      });

      it("races: 10 parallel FIRST saves with If-None-Match: * → exactly 1 wins", async () => {
        const { availability, doctorId } = await withDoctor();
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            availability.saveSchedule(
              doctorId,
              { slotMinutes: 15, weeklyHours: [{ day: "tuesday", start: `0${index}:00`, end: `0${index}:30` }], updatedAt: SAVED_AT },
              { kind: "absent" },
            ),
          ),
        );
        const winners = results.filter((result) => result.status === "fulfilled");
        assert.equal(winners.length, 1);
        for (const result of results) if (result.status === "rejected") assert.ok(result.reason instanceof VersionMismatchError);
        // Only the winner's single interval is stored: no loser's hours were merged in.
        assert.equal((await availability.findSchedule(doctorId))?.weeklyHours.length, 1);
      });

      it("listSchedules returns every saved schedule with its hours, ordered by doctor id", async () => {
        const { doctors, availability, doctorId } = await withDoctor();
        const other = (await doctors.create(newDoctor())).id;
        const withoutSchedule = (await doctors.create(newDoctor())).id;
        assert.deepEqual(await availability.listSchedules(), []);
        const first = await availability.saveSchedule(doctorId, {
          slotMinutes: 15,
          weeklyHours: [{ day: "monday", start: "09:00", end: "12:00" }],
          updatedAt: SAVED_AT,
        });
        const second = await availability.saveSchedule(other, { slotMinutes: 30, weeklyHours: [], updatedAt: SAVED_AT });
        const all = await availability.listSchedules();
        assert.deepEqual(all, [first, second].sort((a, b) => a!.doctorId.localeCompare(b!.doctorId)));
        assert.ok(!all.some((schedule) => schedule.doctorId === withoutSchedule));
      });

      it("returns undefined when the doctor does not exist", async () => {
        const { availability } = await options.create();
        assert.equal(await availability.saveSchedule(UNKNOWN_ID, { slotMinutes: 15, weeklyHours: [], updatedAt: SAVED_AT }), undefined);
      });

      it("races: 10 parallel saves with the same expected version → exactly 1 wins", async () => {
        const { availability, doctorId } = await withDoctor();
        const first = await availability.saveSchedule(doctorId, { slotMinutes: 15, weeklyHours: [], updatedAt: SAVED_AT });
        assert.ok(first);
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            availability.saveSchedule(
              doctorId,
              { slotMinutes: 15, weeklyHours: [{ day: "monday", start: `0${index}:00`, end: `0${index}:30` }], updatedAt: SAVED_AT },
              versions(first.version),
            ),
          ),
        );
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        assert.equal(rejected.length, 9);
        for (const result of rejected) assert.ok(result.reason instanceof VersionMismatchError);
        // The winner's hours are all there, nobody else's leaked in.
        assert.equal((await availability.findSchedule(doctorId))?.weeklyHours.length, 1);
      });
    });

    describe("time-off", () => {
      it("adds time-off with a GUID id and lists ranges overlapping a window, in time order", async () => {
        const { availability, doctorId } = await withDoctor();
        const later = await availability.addTimeOff(
          timeOff(doctorId, "2026-12-24T00:00:00.000Z", "2026-12-26T00:00:00.000Z", { reason: "Holiday" }),
        );
        const earlier = await availability.addTimeOff(timeOff(doctorId, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z"));
        assert.ok(later && earlier);
        assert.match(later.id, GUID);
        assert.deepEqual(later, {
          id: later.id,
          doctorId,
          startsAt: "2026-12-24T00:00:00.000Z",
          endsAt: "2026-12-26T00:00:00.000Z",
          reason: "Holiday",
          createdBy: "staff-1",
          createdAt: SAVED_AT,
        });

        const all = await availability.listTimeOff(doctorId, "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
        assert.deepEqual(all.map((entry) => entry.id), [earlier.id, later.id]);
        // Half-open window: a range ending exactly at `from`, or starting exactly at `to`, is outside.
        assert.deepEqual(await availability.listTimeOff(doctorId, "2026-12-10T06:00:00.000Z", "2026-12-24T00:00:00.000Z"), []);
        assert.deepEqual(
          ranges(await availability.listTimeOff(doctorId, "2026-12-25T00:00:00.000Z", "2026-12-25T01:00:00.000Z")),
          ["2026-12-24T00:00:00.000Z/2026-12-26T00:00:00.000Z"],
        );
        assert.deepEqual(await availability.listTimeOff(UNKNOWN_ID, "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"), []);
      });

      it("rejects an overlapping range with the conflicting id; touching ranges are fine", async () => {
        const { availability, doctorId } = await withDoctor();
        const morning = await availability.addTimeOff(timeOff(doctorId, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z"));
        assert.ok(morning);
        for (const [startsAt, endsAt] of [
          ["2026-12-10T05:00:00.000Z", "2026-12-10T07:00:00.000Z"], // overlaps the end
          ["2026-12-10T02:00:00.000Z", "2026-12-10T03:00:00.001Z"], // overlaps the start by 1 ms
          ["2026-12-10T04:00:00.000Z", "2026-12-10T05:00:00.000Z"], // inside
          ["2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z"], // covers it
        ] as const) {
          await assert.rejects(
            availability.addTimeOff(timeOff(doctorId, startsAt, endsAt)),
            (error: unknown) => error instanceof RangeOverlapError && error.conflictingId === morning.id,
          );
        }
        assert.ok(await availability.addTimeOff(timeOff(doctorId, "2026-12-10T06:00:00.000Z", "2026-12-10T08:00:00.000Z")));
        assert.ok(await availability.addTimeOff(timeOff(doctorId, "2026-12-10T01:00:00.000Z", "2026-12-10T03:00:00.000Z")));
        assert.equal((await availability.listTimeOff(doctorId, "2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z")).length, 3);
      });

      it("overlap is per doctor", async () => {
        const { doctors, availability, doctorId } = await withDoctor();
        const other = await doctors.create(newDoctor());
        assert.ok(await availability.addTimeOff(timeOff(doctorId, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z")));
        assert.ok(await availability.addTimeOff(timeOff(other.id, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z")));
      });

      it("returns undefined when adding time-off for a missing doctor", async () => {
        const { availability } = await options.create();
        assert.equal(await availability.addTimeOff(timeOff(UNKNOWN_ID, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z")), undefined);
      });

      it("deletes only the doctor's own time-off; a second delete is false", async () => {
        const { doctors, availability, doctorId } = await withDoctor();
        const other = await doctors.create(newDoctor());
        const entry = await availability.addTimeOff(timeOff(doctorId, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z"));
        assert.ok(entry);
        assert.equal(await availability.deleteTimeOff(other.id, entry.id), false);
        assert.equal(await availability.deleteTimeOff(doctorId, UNKNOWN_ID), false);
        assert.equal(await availability.deleteTimeOff(doctorId, entry.id.toUpperCase()), true);
        assert.equal(await availability.deleteTimeOff(doctorId, entry.id), false);
      });

      it("races: 10 parallel overlapping adds → exactly 1 succeeds", async () => {
        const { availability, doctorId } = await withDoctor();
        const results = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            availability.addTimeOff(timeOff(doctorId, `2026-12-10T0${index}:00:00.000Z`, "2026-12-10T10:00:00.000Z")),
          ),
        );
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        for (const result of rejected) assert.ok(result.reason instanceof RangeOverlapError);
        assert.equal(rejected.length, 9);
      });
    });

    it("deleting the doctor deletes their availability (cascade)", async () => {
      const { doctors, availability, doctorId } = await withDoctor();
      await availability.saveSchedule(doctorId, { slotMinutes: 15, weeklyHours: [{ day: "monday", start: "09:00", end: "17:00" }], updatedAt: SAVED_AT });
      await availability.addTimeOff(timeOff(doctorId, "2026-12-10T03:00:00.000Z", "2026-12-10T06:00:00.000Z"));
      assert.equal(await doctors.delete(doctorId), true);
      assert.equal(await availability.findSchedule(doctorId), undefined);
      assert.deepEqual(await availability.listTimeOff(doctorId, "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"), []);
    });
  });
}
