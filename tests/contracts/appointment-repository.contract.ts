/**
 * The appointment repository's CONTRACT, run against every implementation: in-memory in
 * `npm test`, SQL Server in `npm run test:integration`. All data is fictional.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import type { AppointmentRepository, NewAppointment } from "../../src/modules/appointments/appointment.repository.js";
import type { DoctorRepository } from "../../src/modules/doctors/doctor.repository.js";
import type { PatientRepository } from "../../src/modules/patients/patient.repository.js";
import {
  DuplicateKeyError,
  InvalidStateError,
  RangeOverlapError,
  VersionMismatchError,
} from "../../src/repositories/repository-errors.js";
import { newDoctor } from "./doctor-repository.contract.js";

export interface AppointmentRepositories {
  doctors: DoctorRepository;
  patients: PatientRepository;
  appointments: AppointmentRepository;
}

export interface AppointmentRepositoryContractOptions {
  /** Returns EMPTY repositories. Called at the start of every test. */
  create: () => Promise<AppointmentRepositories>;
  close?: () => Promise<void>;
  skip?: false | string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[0-9A-F]{16}$/;
const UNKNOWN_ID = "6f1d3c8e-2b7a-4c1e-9f00-000000000000";
const AT = "2026-12-03T09:00:00.000Z";
const HASH = "a".repeat(64);

let keyCounter = 0;

export function describeAppointmentRepositoryContract(name: string, options: AppointmentRepositoryContractOptions): void {
  describe(`AppointmentRepository contract: ${name}`, { skip: options.skip ?? false }, () => {
    if (options.close !== undefined) after(options.close);

    async function setup() {
      const repos = await options.create();
      const doctor = await repos.doctors.create(newDoctor());
      const patient = await repos.patients.create({
        firstName: "Contract",
        lastName: "Patient",
        dateOfBirth: "1990-01-01",
        phone: "+15550100999",
        email: null,
        preferredLanguage: "en",
        userId: null,
        createdAt: AT,
        updatedAt: AT,
      });
      const booking = (startsAt: string, endsAt: string, overrides: Partial<NewAppointment> = {}): NewAppointment => {
        keyCounter += 1;
        return {
          doctorId: doctor.id,
          patientId: patient.id,
          startsAt,
          endsAt,
          reason: null,
          createdBy: "reception-1",
          idempotencyKey: `key-${keyCounter}`,
          requestHash: HASH,
          createdAt: AT,
          updatedAt: AT,
          ...overrides,
        };
      };
      return { ...repos, doctorId: doctor.id, patientId: patient.id, booking };
    }

    it("books an appointment and reads it back by id and by (createdBy, idempotencyKey)", async () => {
      const { appointments, doctorId, patientId, booking } = await setup();
      const input = booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z", { reason: "Check-up", idempotencyKey: "Key-A" });
      const booked = await appointments.book(input);
      assert.ok(booked);
      assert.match(booked.id, GUID);
      assert.match(booked.version, VERSION);
      assert.deepEqual(booked, {
        ...input,
        id: booked.id,
        doctorId,
        patientId,
        status: "booked",
        cancelledAt: null,
        cancelledBy: null,
        version: booked.version,
      });
      assert.deepEqual(await appointments.findById(booked.id.toUpperCase()), booked);
      assert.deepEqual(await appointments.findByIdempotencyKey("reception-1", "Key-A"), booked);
      // Keys and user IDs are case-sensitive (BIN2), and scoped per user.
      assert.equal(await appointments.findByIdempotencyKey("reception-1", "key-a"), undefined);
      assert.equal(await appointments.findByIdempotencyKey("reception-2", "Key-A"), undefined);
      assert.equal(await appointments.findById(UNKNOWN_ID), undefined);
    });

    it("rejects a reused idempotency key of the same user; another user may use the same key", async () => {
      const { appointments, booking } = await setup();
      assert.ok(await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z", { idempotencyKey: "same" })));
      await assert.rejects(
        appointments.book(booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z", { idempotencyKey: "same" })),
        (error: unknown) => error instanceof DuplicateKeyError && error.field === "idempotencyKey",
      );
      assert.ok(
        await appointments.book(
          booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z", { idempotencyKey: "same", createdBy: "reception-2" }),
        ),
      );
    });

    it("rejects an overlapping booking of the same doctor (with the conflicting id); touching is fine", async () => {
      const { appointments, booking } = await setup();
      const first = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      assert.ok(first);
      for (const [startsAt, endsAt] of [
        ["2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"], // the same slot
        ["2030-01-07T14:15:00.000Z", "2030-01-07T14:45:00.000Z"], // half of it (after a slot-length change)
        ["2030-01-07T13:45:00.000Z", "2030-01-07T14:15:00.000Z"],
      ] as const) {
        await assert.rejects(
          appointments.book(booking(startsAt, endsAt)),
          (error: unknown) => error instanceof RangeOverlapError && error.conflictingId === first.id,
        );
      }
      assert.ok(await appointments.book(booking("2030-01-07T14:30:00.000Z", "2030-01-07T15:00:00.000Z")));
      assert.ok(await appointments.book(booking("2030-01-07T13:30:00.000Z", "2030-01-07T14:00:00.000Z")));
    });

    it("another doctor's slot at the same time is independent; an unknown doctor → undefined", async () => {
      const { doctors, appointments, booking } = await setup();
      const other = await doctors.create(newDoctor());
      assert.ok(await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z")));
      assert.ok(await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z", { doctorId: other.id })));
      assert.equal(await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z", { doctorId: UNKNOWN_ID })), undefined);
    });

    it("cancel is idempotent and frees the slot; a stale version → VersionMismatchError", async () => {
      const { appointments, booking } = await setup();
      const booked = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      assert.ok(booked);
      await assert.rejects(appointments.cancel(booked.id, { cancelledAt: AT, cancelledBy: "x" }, ["0000000000000001"]), VersionMismatchError);

      const cancelled = await appointments.cancel(booked.id, { cancelledAt: "2026-12-03T10:00:00.000Z", cancelledBy: "pt-1" }, [booked.version]);
      assert.ok(cancelled);
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.cancelledAt, "2026-12-03T10:00:00.000Z");
      assert.equal(cancelled.cancelledBy, "pt-1");
      assert.notEqual(cancelled.version, booked.version);

      // Again (even with the old version): unchanged, no error.
      assert.deepEqual(await appointments.cancel(booked.id, { cancelledAt: AT, cancelledBy: "someone-else" }, [booked.version]), cancelled);
      assert.equal(await appointments.cancel(UNKNOWN_ID, { cancelledAt: AT, cancelledBy: "x" }), undefined);

      // The slot is free again.
      assert.ok(await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z")));
    });

    it("reschedule: needs the current version, moves the times, ignores its own old slot, rejects overlaps and cancelled ones", async () => {
      const { appointments, booking } = await setup();
      const a = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      const b = await appointments.book(booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z"));
      assert.ok(a && b);
      const move = (startsAt: string, endsAt: string) => ({ startsAt, endsAt, updatedAt: "2026-12-03T11:00:00.000Z" });

      await assert.rejects(appointments.reschedule(a.id, move("2030-01-07T16:00:00.000Z", "2030-01-07T16:30:00.000Z"), ["0000000000000001"]), VersionMismatchError);
      await assert.rejects(
        appointments.reschedule(a.id, move("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z"), [a.version]),
        (error: unknown) => error instanceof RangeOverlapError && error.conflictingId === b.id,
      );
      // Overlapping only its OWN current slot is fine (e.g. shifting by 15 minutes).
      const shifted = await appointments.reschedule(a.id, move("2030-01-07T14:15:00.000Z", "2030-01-07T14:45:00.000Z"), [a.version]);
      assert.ok(shifted);
      assert.equal(shifted.startsAt, "2030-01-07T14:15:00.000Z");
      assert.equal(shifted.updatedAt, "2026-12-03T11:00:00.000Z");
      assert.notEqual(shifted.version, a.version);
      assert.equal(await appointments.reschedule(UNKNOWN_ID, move("2030-01-07T16:00:00.000Z", "2030-01-07T16:30:00.000Z"), [a.version]), undefined);

      const cancelled = await appointments.cancel(b.id, { cancelledAt: AT, cancelledBy: "x" });
      assert.ok(cancelled);
      await assert.rejects(
        appointments.reschedule(b.id, move("2030-01-07T17:00:00.000Z", "2030-01-07T17:30:00.000Z"), [cancelled.version]),
        (error: unknown) => error instanceof InvalidStateError && error.state === "cancelled",
      );
    });

    it("lists with filters (doctor, patient, status, start range), sorted by start, paged without losing rows", async () => {
      const { doctors, appointments, booking, doctorId, patientId } = await setup();
      const other = await doctors.create(newDoctor());
      const starts = ["2030-01-07T14:00:00.000Z", "2030-01-08T14:00:00.000Z", "2030-01-09T14:00:00.000Z"];
      const mine = [];
      for (const start of [...starts].reverse()) {
        const end = new Date(Date.parse(start) + 30 * 60_000).toISOString();
        mine.push(await appointments.book(booking(start, end)));
      }
      const theirs = await appointments.book(booking(starts[0]!, "2030-01-07T14:30:00.000Z", { doctorId: other.id }));
      assert.ok(theirs);
      await appointments.cancel(mine[0]!.id, { cancelledAt: AT, cancelledBy: "x" }); // the 2030-01-09 one

      const page = async (query: Partial<Parameters<AppointmentRepository["findPage"]>[0]>) =>
        appointments.findPage({ page: 1, pageSize: 50, sortOrder: "asc", ...query });
      const startsOf = (result: Awaited<ReturnType<typeof page>>) => result.items.map((item) => item.startsAt);

      assert.deepEqual(startsOf(await page({ doctorId })), starts);
      assert.deepEqual(startsOf(await page({ doctorId, sortOrder: "desc" })), [...starts].reverse());
      assert.deepEqual(startsOf(await page({ doctorId, status: "booked" })), starts.slice(0, 2));
      assert.deepEqual((await page({ status: "cancelled" })).items.map((item) => item.status), ["cancelled"]);
      assert.equal((await page({ patientId })).totalRecords, 4);
      assert.equal((await page({ patientId: UNKNOWN_ID })).totalRecords, 0);
      assert.deepEqual(startsOf(await page({ doctorId, from: starts[1], to: starts[2] })), [starts[1]]);

      const pages = [];
      for (let number = 1; number <= 3; number += 1) {
        const result = await page({ page: number, pageSize: 2 });
        assert.equal(result.totalRecords, 4);
        pages.push(...result.items.map((item) => item.id));
      }
      assert.equal(new Set(pages).size, 4, "every row exactly once across pages (ties on startsAt included)");
    });

    it("listBooked returns the doctor's booked appointments overlapping a window; hasBooked = 'their patient'", async () => {
      const { appointments, booking, doctorId, patientId } = await setup();
      const a = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      const b = await appointments.book(booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z"));
      assert.ok(a && b);
      assert.equal(await appointments.hasBooked(doctorId, patientId), true);
      await appointments.cancel(b.id, { cancelledAt: AT, cancelledBy: "x" });
      assert.deepEqual(
        (await appointments.listBooked(doctorId, "2030-01-07T00:00:00.000Z", "2030-01-08T00:00:00.000Z")).map((item) => item.id),
        [a.id],
      );
      assert.deepEqual(await appointments.listBooked(doctorId, "2030-01-07T14:30:00.000Z", "2030-01-07T15:00:00.000Z"), []);
      await appointments.cancel(a.id, { cancelledAt: AT, cancelledBy: "x" });
      assert.equal(await appointments.hasBooked(doctorId, patientId), false);
      assert.equal(await appointments.hasBooked(UNKNOWN_ID, patientId), false);
    });

    it("races: 20 parallel bookings of one slot → exactly 1 succeeds, 19 RangeOverlapError", async () => {
      const { appointments, booking } = await setup();
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"))),
      );
      const winners = results.filter((result) => result.status === "fulfilled");
      const losers = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 19);
      for (const loser of losers) assert.ok(loser.reason instanceof RangeOverlapError, String(loser.reason));
    });

    it("races: two appointments rescheduled into the same free slot at once → exactly 1 wins", async () => {
      const { appointments, booking } = await setup();
      const a = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      const b = await appointments.book(booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z"));
      assert.ok(a && b);
      const target = { startsAt: "2030-01-07T16:00:00.000Z", endsAt: "2030-01-07T16:30:00.000Z", updatedAt: AT };
      const results = await Promise.allSettled([
        appointments.reschedule(a.id, target, [a.version]),
        appointments.reschedule(b.id, target, [b.version]),
      ]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      assert.ok(rejected?.reason instanceof RangeOverlapError);
    });

    it("races: reschedule vs cancel with the same version → exactly one of them applies", async () => {
      const { appointments, booking } = await setup();
      const a = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      assert.ok(a);
      const [moved, cancelled] = await Promise.allSettled([
        appointments.reschedule(a.id, { startsAt: "2030-01-07T16:00:00.000Z", endsAt: "2030-01-07T16:30:00.000Z", updatedAt: AT }, [a.version]),
        appointments.cancel(a.id, { cancelledAt: AT, cancelledBy: "x" }, [a.version]),
      ]);
      assert.equal([moved, cancelled].filter((result) => result?.status === "fulfilled").length, 1);
      const final = await appointments.findById(a.id);
      if (moved?.status === "fulfilled") {
        assert.equal(final?.status, "booked");
        assert.equal(final?.startsAt, "2030-01-07T16:00:00.000Z");
      } else {
        assert.equal(final?.status, "cancelled");
        assert.equal(final?.startsAt, "2030-01-07T14:00:00.000Z");
      }
    });

    it("races: 10 parallel bookings with ONE idempotency key → 1 booked, 9 DuplicateKeyError(idempotencyKey), never RangeOverlapError", async () => {
      const { appointments, booking } = await setup();
      const input = booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z", { idempotencyKey: "retry-race" });
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => appointments.book({ ...input })));
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      for (const result of results) {
        if (result.status === "rejected") {
          assert.ok(result.reason instanceof DuplicateKeyError, String(result.reason));
          assert.equal(result.reason.field, "idempotencyKey", "a retry must be recognized as a retry, not as a taken slot");
        }
      }
    });

    it("deleting a patient or a doctor removes their appointments (ON DELETE CASCADE)", async () => {
      const { appointments, doctors, patients, doctorId, patientId, booking } = await setup();
      const other = await patients.create({
        firstName: "Second",
        lastName: "Patient",
        dateOfBirth: "1985-05-05",
        phone: "+15550100998",
        email: null,
        preferredLanguage: "en",
        userId: null,
        createdAt: AT,
        updatedAt: AT,
      });
      const first = await appointments.book(booking("2030-01-07T14:00:00.000Z", "2030-01-07T14:30:00.000Z"));
      const second = await appointments.book(booking("2030-01-07T15:00:00.000Z", "2030-01-07T15:30:00.000Z", { patientId: other.id }));
      assert.ok(first && second);

      assert.equal(await patients.delete(patientId), true);
      assert.equal(await appointments.findById(first.id), undefined);
      assert.equal(await appointments.findByIdempotencyKey(first.createdBy, first.idempotencyKey), undefined);
      assert.equal(await appointments.hasBooked(doctorId, patientId), false);
      assert.deepEqual(
        (await appointments.findPage({ page: 1, pageSize: 10, sortOrder: "asc" })).items.map((item) => item.id),
        [second.id],
      );

      assert.equal(await doctors.delete(doctorId), true);
      assert.equal(await appointments.findById(second.id), undefined);
      assert.deepEqual(await appointments.listBooked(doctorId, "2030-01-01T00:00:00.000Z", "2030-02-01T00:00:00.000Z"), []);
      assert.equal((await appointments.findPage({ page: 1, pageSize: 10, sortOrder: "asc" })).totalRecords, 0);
    });
  });
}
