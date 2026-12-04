import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dayName,
  dayNumber,
  expandWeeklyHours,
  minutesOfDay,
  rangesOverlap,
  slotsOf,
  subtractRanges,
  todayIn,
  toLocalString,
  toUtcString,
  type WorkingInterval,
} from "../../src/modules/availability/clinic-time.js";

const NEW_YORK = "America/New_York";
const DHAKA = "Asia/Dhaka";
const date = (value: string) => Temporal.PlainDate.from(value);
const at = (value: string) => Temporal.Instant.from(value);

/** Compact view of intervals: [local date, UTC start, UTC end]. */
function utc(intervals: readonly WorkingInterval[]): [string, string, string][] {
  return intervals.map((interval) => [interval.date, toUtcString(interval.startsAt), toUtcString(interval.endsAt)]);
}

describe("clinic-time basics", () => {
  it("maps ISO day numbers (1 = Monday) both ways", () => {
    assert.equal(dayNumber("monday"), 1);
    assert.equal(dayNumber("sunday"), 7);
    assert.equal(dayName(3), "wednesday");
    assert.throws(() => dayName(0), RangeError);
    assert.throws(() => dayName(8), RangeError);
  });

  it("converts HH:MM to minutes after midnight", () => {
    assert.equal(minutesOfDay("00:00"), 0);
    assert.equal(minutesOfDay("09:30"), 570);
    assert.equal(minutesOfDay("23:55"), 1435);
  });

  it("todayIn uses the clinic's date, not the UTC date", () => {
    // 2026-12-03 20:30 UTC is already 2026-12-04 02:30 in Dhaka (UTC+6) ...
    assert.equal(todayIn(DHAKA, new Date("2026-12-03T20:30:00Z")).toString(), "2026-12-04");
    // ... and still 2026-12-03 15:30 in New York (UTC-5).
    assert.equal(todayIn(NEW_YORK, new Date("2026-12-03T20:30:00Z")).toString(), "2026-12-03");
  });

  it("formats instants as UTC (Z, milliseconds) and as local time with the offset of that moment", () => {
    const instant = at("2026-07-01T13:00:00Z");
    assert.equal(toUtcString(instant), "2026-07-01T13:00:00.000Z");
    assert.equal(toLocalString(instant, NEW_YORK), "2026-07-01T09:00:00-04:00");
    assert.equal(toLocalString(at("2026-12-01T14:00:00Z"), NEW_YORK), "2026-12-01T09:00:00-05:00");
    assert.equal(toLocalString(instant, DHAKA), "2026-07-01T19:00:00+06:00");
  });
});

describe("expandWeeklyHours", () => {
  it("Asia/Dhaka (no DST): every Monday 09:00-17:00 is 03:00-11:00 UTC", () => {
    const intervals = expandWeeklyHours([{ day: "monday", start: "09:00", end: "17:00" }], DHAKA, date("2026-12-07"), 14);
    assert.deepEqual(utc(intervals), [
      ["2026-12-07", "2026-12-07T03:00:00.000Z", "2026-12-07T11:00:00.000Z"],
      ["2026-12-14", "2026-12-14T03:00:00.000Z", "2026-12-14T11:00:00.000Z"],
    ]);
  });

  it("New York, spring forward (2026-03-08): local 09:00 stays 09:00, UTC moves from 14:00 to 13:00", () => {
    const hours = [
      { day: "saturday", start: "09:00", end: "17:00" },
      { day: "monday", start: "09:00", end: "17:00" },
    ] as const;
    const intervals = expandWeeklyHours(hours, NEW_YORK, date("2026-03-07"), 3);
    assert.deepEqual(utc(intervals), [
      ["2026-03-07", "2026-03-07T14:00:00.000Z", "2026-03-07T22:00:00.000Z"], // EST, UTC-5
      ["2026-03-09", "2026-03-09T13:00:00.000Z", "2026-03-09T21:00:00.000Z"], // EDT, UTC-4
    ]);
    assert.equal(toLocalString(intervals[1]!.startsAt, NEW_YORK), "2026-03-09T09:00:00-04:00");
  });

  it("New York, fall back (2026-11-01): UTC moves from 13:00 back to 14:00", () => {
    const hours = [
      { day: "saturday", start: "09:00", end: "17:00" },
      { day: "monday", start: "09:00", end: "17:00" },
    ] as const;
    assert.deepEqual(utc(expandWeeklyHours(hours, NEW_YORK, date("2026-10-31"), 3)), [
      ["2026-10-31", "2026-10-31T13:00:00.000Z", "2026-10-31T21:00:00.000Z"], // EDT
      ["2026-11-02", "2026-11-02T14:00:00.000Z", "2026-11-02T22:00:00.000Z"], // EST
    ]);
  });

  it("a nonexistent local time (02:30 on spring-forward night) moves forward to 03:30 EDT", () => {
    const [interval] = expandWeeklyHours([{ day: "sunday", start: "02:30", end: "04:00" }], NEW_YORK, date("2026-03-08"), 1);
    assert.ok(interval);
    assert.equal(toLocalString(interval.startsAt, NEW_YORK), "2026-03-08T03:30:00-04:00");
    assert.equal(toUtcString(interval.startsAt), "2026-03-08T07:30:00.000Z");
    // 03:30 → 04:00 EDT: 30 real minutes.
    assert.equal(interval.endsAt.since(interval.startsAt).total("minutes"), 30);
  });

  it("an ambiguous local time (01:30 on fall-back night) resolves to the EARLIER one (EDT)", () => {
    const [interval] = expandWeeklyHours([{ day: "sunday", start: "01:30", end: "03:00" }], NEW_YORK, date("2026-11-01"), 1);
    assert.ok(interval);
    assert.equal(toLocalString(interval.startsAt, NEW_YORK), "2026-11-01T01:30:00-04:00");
    assert.equal(toUtcString(interval.startsAt), "2026-11-01T05:30:00.000Z");
    // 01:30 EDT → 03:00 EST is 2.5 real hours (the 01:00-02:00 hour happens twice).
    assert.equal(interval.endsAt.since(interval.startsAt).total("minutes"), 150);
  });

  it("a shift 01:00-03:00 lasts 1 hour on spring-forward night and 3 hours on fall-back night", () => {
    const night = [{ day: "sunday", start: "01:00", end: "03:00" }] as const;
    const [spring] = expandWeeklyHours(night, NEW_YORK, date("2026-03-08"), 1);
    const [fall] = expandWeeklyHours(night, NEW_YORK, date("2026-11-01"), 1);
    assert.equal(spring!.endsAt.since(spring!.startsAt).total("hours"), 1);
    assert.equal(fall!.endsAt.since(fall!.startsAt).total("hours"), 3);
  });

  it("an interval inside the DST gap is pushed forward whole (02:00-02:30 → 03:00-03:30 EDT)", () => {
    const [interval] = expandWeeklyHours([{ day: "sunday", start: "02:00", end: "02:30" }], NEW_YORK, date("2026-03-08"), 1);
    assert.ok(interval);
    assert.equal(toLocalString(interval.startsAt, NEW_YORK), "2026-03-08T03:00:00-04:00");
    assert.equal(toLocalString(interval.endsAt, NEW_YORK), "2026-03-08T03:30:00-04:00");
  });

  it("an interval whose start is pushed past its end disappears (02:30-03:00 → nothing to work)", () => {
    const intervals = expandWeeklyHours([{ day: "sunday", start: "02:30", end: "03:00" }], NEW_YORK, date("2026-03-08"), 1);
    assert.deepEqual(intervals, []);
  });

  it("sorts several intervals per day and skips days without rules", () => {
    const hours = [
      { day: "tuesday", start: "14:00", end: "18:00" },
      { day: "tuesday", start: "09:00", end: "12:00" },
    ] as const;
    assert.deepEqual(utc(expandWeeklyHours(hours, DHAKA, date("2026-12-07"), 2)), [
      ["2026-12-08", "2026-12-08T03:00:00.000Z", "2026-12-08T06:00:00.000Z"],
      ["2026-12-08", "2026-12-08T08:00:00.000Z", "2026-12-08T12:00:00.000Z"],
    ]);
  });
});

describe("subtractRanges", () => {
  const day = expandWeeklyHours([{ day: "monday", start: "09:00", end: "17:00" }], DHAKA, date("2026-12-07"), 1);
  const cut = (startsAt: string, endsAt: string) => ({ startsAt: at(startsAt), endsAt: at(endsAt) });

  it("keeps intervals that a cut does not touch (half-open: touching is not overlapping)", () => {
    assert.deepEqual(utc(subtractRanges(day, [cut("2026-12-07T11:00:00Z", "2026-12-07T12:00:00Z")])), utc(day));
    assert.deepEqual(utc(subtractRanges(day, [cut("2026-12-07T01:00:00Z", "2026-12-07T03:00:00Z")])), utc(day));
  });

  it("splits an interval around a cut in the middle", () => {
    assert.deepEqual(utc(subtractRanges(day, [cut("2026-12-07T06:00:00Z", "2026-12-07T07:00:00Z")])), [
      ["2026-12-07", "2026-12-07T03:00:00.000Z", "2026-12-07T06:00:00.000Z"],
      ["2026-12-07", "2026-12-07T07:00:00.000Z", "2026-12-07T11:00:00.000Z"],
    ]);
  });

  it("trims the start or the end", () => {
    assert.deepEqual(utc(subtractRanges(day, [cut("2026-12-07T00:00:00Z", "2026-12-07T05:00:00Z")])), [
      ["2026-12-07", "2026-12-07T05:00:00.000Z", "2026-12-07T11:00:00.000Z"],
    ]);
    assert.deepEqual(utc(subtractRanges(day, [cut("2026-12-07T09:00:00Z", "2026-12-08T00:00:00Z")])), [
      ["2026-12-07", "2026-12-07T03:00:00.000Z", "2026-12-07T09:00:00.000Z"],
    ]);
  });

  it("removes an interval covered completely, and applies several cuts", () => {
    assert.deepEqual(subtractRanges(day, [cut("2026-12-07T03:00:00Z", "2026-12-07T11:00:00Z")]), []);
    assert.deepEqual(
      utc(subtractRanges(day, [cut("2026-12-07T04:00:00Z", "2026-12-07T05:00:00Z"), cut("2026-12-07T08:00:00Z", "2026-12-07T09:00:00Z")])),
      [
        ["2026-12-07", "2026-12-07T03:00:00.000Z", "2026-12-07T04:00:00.000Z"],
        ["2026-12-07", "2026-12-07T05:00:00.000Z", "2026-12-07T08:00:00.000Z"],
        ["2026-12-07", "2026-12-07T09:00:00.000Z", "2026-12-07T11:00:00.000Z"],
      ],
    );
  });
});

describe("slotsOf (the fixed slot grid)", () => {
  it("cuts each interval from its start into back-to-back slots and drops a too-short remainder", () => {
    const intervals = expandWeeklyHours([{ day: "monday", start: "09:00", end: "10:40" }], DHAKA, date("2026-12-07"), 1);
    assert.deepEqual(utc(slotsOf(intervals, 30)), [
      ["2026-12-07", "2026-12-07T03:00:00.000Z", "2026-12-07T03:30:00.000Z"],
      ["2026-12-07", "2026-12-07T03:30:00.000Z", "2026-12-07T04:00:00.000Z"],
      ["2026-12-07", "2026-12-07T04:00:00.000Z", "2026-12-07T04:30:00.000Z"],
    ]);
  });

  it("keeps local slot times across DST (New York, 09:00 before and after spring-forward)", () => {
    const hours = [{ day: "monday", start: "09:00", end: "09:30" }] as const;
    const slots = slotsOf(expandWeeklyHours(hours, NEW_YORK, date("2026-03-02"), 8), 15);
    assert.deepEqual(
      slots.map((slot) => toLocalString(slot.startsAt, NEW_YORK)),
      ["2026-03-02T09:00:00-05:00", "2026-03-02T09:15:00-05:00", "2026-03-09T09:00:00-04:00", "2026-03-09T09:15:00-04:00"],
    );
  });

  it("rangesOverlap is half-open", () => {
    const range = (a: string, b: string) => ({ startsAt: at(a), endsAt: at(b) });
    assert.equal(rangesOverlap(range("2026-01-01T09:00:00Z", "2026-01-01T10:00:00Z"), range("2026-01-01T10:00:00Z", "2026-01-01T11:00:00Z")), false);
    assert.equal(rangesOverlap(range("2026-01-01T09:00:00Z", "2026-01-01T10:00:00Z"), range("2026-01-01T09:59:00Z", "2026-01-01T11:00:00Z")), true);
  });
});
