/**
 * Clinic time: turning LOCAL wall-clock rules ("Mondays 09:00-17:00 in America/New_York") into
 * exact UTC instants, with the built-in Temporal API (Node 26). No hand-written offset math:
 * the IANA time-zone database (via ICU) knows every DST change.
 *
 * Two DST traps, and what happens here (Temporal's default "compatible" disambiguation,
 * the same rule as calendar apps / RFC 5545):
 *   - spring forward: 02:30 does not exist → moved forward by the gap → 03:30 (new offset);
 *   - fall back: 01:30 happens twice → the EARLIER one (still the summer offset).
 * So a shift "01:00-03:00" lasts 1 hour on spring-forward night and 3 hours on fall-back night:
 * real elapsed time, which is what a clinic pays for and books.
 */

/** ISO order: index + 1 is Temporal's dayOfWeek (1 = Monday ... 7 = Sunday). */
export const DAYS_OF_WEEK = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type DayOfWeek = (typeof DAYS_OF_WEEK)[number];

/** A weekly rule in local wall-clock time. start/end are "HH:MM", end > start, same day. */
export interface WeeklyHours {
  day: DayOfWeek;
  start: string;
  end: string;
}

/** A half-open range [startsAt, endsAt) of exact instants. */
export interface InstantRange {
  startsAt: Temporal.Instant;
  endsAt: Temporal.Instant;
}

/** One concrete working period: the local date it belongs to, and its exact instants. */
export interface WorkingInterval extends InstantRange {
  /** Local calendar date "YYYY-MM-DD" in the clinic's time zone. */
  date: string;
}

export function dayNumber(day: DayOfWeek): number {
  return DAYS_OF_WEEK.indexOf(day) + 1;
}

export function dayName(isoDay: number): DayOfWeek {
  const day = DAYS_OF_WEEK[isoDay - 1];
  if (day === undefined) throw new RangeError(`dayOfWeek must be 1-7, got ${isoDay}`);
  return day;
}

/** "HH:MM" → minutes after midnight. */
export function minutesOfDay(time: string): number {
  const parsed = Temporal.PlainTime.from(time);
  return parsed.hour * 60 + parsed.minute;
}

/** Today's date in the clinic's zone (at instant `now`). Around midnight it differs from the UTC date. */
export function todayIn(timeZone: string, now: Date): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone).toPlainDate();
}

/** "2026-03-09T09:00:00-04:00": local wall-clock time with its offset (no zone name). */
export function toLocalString(instant: Temporal.Instant, timeZone: string): string {
  return instant.toZonedDateTimeISO(timeZone).toString({ timeZoneName: "never", smallestUnit: "second" });
}

/** "2026-03-09T13:00:00.000Z": the storage and wire format for instants (same as Date#toISOString). */
export function toUtcString(instant: Temporal.Instant): string {
  return new Date(instant.epochMilliseconds).toISOString();
}

/**
 * Expands weekly rules into concrete UTC intervals for `days` local dates starting at `from`.
 * Each local date is resolved separately in `timeZone`, so the UTC times shift by an hour
 * across a DST change while the local times stay the same. Sorted by start.
 */
export function expandWeeklyHours(
  hours: readonly WeeklyHours[],
  timeZone: string,
  from: Temporal.PlainDate,
  days: number,
): WorkingInterval[] {
  const intervals: WorkingInterval[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    const date = from.add({ days: offset });
    for (const rule of hours) {
      if (dayNumber(rule.day) !== date.dayOfWeek) continue;
      const startsAt = date.toZonedDateTime({ timeZone, plainTime: Temporal.PlainTime.from(rule.start) }).toInstant();
      const endsAt = date.toZonedDateTime({ timeZone, plainTime: Temporal.PlainTime.from(rule.end) }).toInstant();
      // Only on spring-forward night: 02:30-03:00 becomes 03:30-03:00 (the start is pushed past the end), nothing to work.
      if (Temporal.Instant.compare(endsAt, startsAt) > 0) intervals.push({ date: date.toString(), startsAt, endsAt });
    }
  }
  return intervals.sort((a, b) => Temporal.Instant.compare(a.startsAt, b.startsAt));
}

/**
 * The fixed slot grid: back-to-back slots of `slotMinutes` from the START of each interval; a
 * remainder shorter than one slot is dropped. Built from the weekly-hours intervals BEFORE
 * time-off is removed, so time-off removes whole slots instead of shifting the grid.
 */
export function slotsOf(intervals: readonly WorkingInterval[], slotMinutes: number): WorkingInterval[] {
  const slots: WorkingInterval[] = [];
  for (const interval of intervals) {
    let startsAt = interval.startsAt;
    for (;;) {
      const endsAt = startsAt.add({ minutes: slotMinutes });
      if (Temporal.Instant.compare(endsAt, interval.endsAt) > 0) break;
      slots.push({ date: interval.date, startsAt, endsAt });
      startsAt = endsAt;
    }
  }
  return slots;
}

/** True when the half-open ranges [a.startsAt, a.endsAt) and [b.startsAt, b.endsAt) share any instant. */
export function rangesOverlap(a: InstantRange, b: InstantRange): boolean {
  return Temporal.Instant.compare(a.startsAt, b.endsAt) < 0 && Temporal.Instant.compare(a.endsAt, b.startsAt) > 0;
}

/** Removes every `cut` (e.g. time-off) from the intervals; pieces that remain keep their local date. */
export function subtractRanges(intervals: readonly WorkingInterval[], cuts: readonly InstantRange[]): WorkingInterval[] {
  let remaining = [...intervals];
  for (const cut of cuts) {
    const next: WorkingInterval[] = [];
    for (const interval of remaining) {
      const overlaps =
        Temporal.Instant.compare(cut.startsAt, interval.endsAt) < 0 && Temporal.Instant.compare(cut.endsAt, interval.startsAt) > 0;
      if (!overlaps) {
        next.push(interval);
        continue;
      }
      if (Temporal.Instant.compare(interval.startsAt, cut.startsAt) < 0) {
        next.push({ ...interval, endsAt: cut.startsAt });
      }
      if (Temporal.Instant.compare(cut.endsAt, interval.endsAt) < 0) {
        next.push({ ...interval, startsAt: cut.endsAt });
      }
    }
    remaining = next;
  }
  return remaining.sort((a, b) => Temporal.Instant.compare(a.startsAt, b.startsAt));
}
