/**
 * Timer tolerance for assertions. Timers are never exact: on Windows, timer
 * granularity can add ~15 ms, and a busy CI machine can add more. Assertions
 * compare against expected timings with this slack instead of exact values.
 */
export const TIMER_TOLERANCE_MS = 40;

/** Timers can also fire a fraction of a millisecond "early" relative to performance.now(). */
export const EARLY_FIRE_TOLERANCE_MS = 5;
