import { roundMs } from "../../utils/timing.js";
import { AUDIO_FRAME_DURATION_MS } from "./realtime.constants.js";
import type { AudioStreamStats } from "./realtime.schemas.js";

export type FrameClassification = "first" | "in-order" | "gap" | "duplicate" | "late";

/** How many recent sequence numbers are remembered to tell duplicates from late frames. */
const RECENT_WINDOW = 512;

/**
 * Watches one audio stream's sequence numbers and timing, the way a voice server
 * monitors caller audio. Over a real network frames can be lost (gap), delivered
 * twice (duplicate) or overtaken by a later frame (late), and arrive unevenly (jitter).
 */
export class AudioStreamTracker {
  private readonly frameDurationMs: number;
  private readonly now: () => number;

  private framesReceived = 0;
  private bytesReceived = 0;
  private gaps = 0;
  private missingFrames = 0;
  private duplicates = 0;
  private lateFrames = 0;
  private lastSequence: number | null = null;
  private expectedNext: number | null = null;
  private readonly recent = new Set<number>();
  private readonly recentOrder: number[] = [];

  private acceptedFrames = 0;
  private firstArrivalMs: number | null = null;
  private lastArrivalMs: number | null = null;
  private jitterMs = 0;

  constructor({ frameDurationMs = AUDIO_FRAME_DURATION_MS, now = () => performance.now() } = {}) {
    this.frameDurationMs = frameDurationMs;
    this.now = now;
  }

  record(sequence: number, byteLength: number): FrameClassification {
    this.framesReceived += 1;
    this.bytesReceived += byteLength;

    if (this.recent.has(sequence)) {
      this.duplicates += 1;
      return "duplicate";
    }
    this.remember(sequence);
    this.updateTiming();
    this.lastSequence = sequence;

    if (this.expectedNext === null) {
      this.expectedNext = sequence + 1;
      return "first";
    }
    if (sequence === this.expectedNext) {
      this.expectedNext += 1;
      return "in-order";
    }
    if (sequence > this.expectedNext) {
      this.gaps += 1;
      this.missingFrames += sequence - this.expectedNext;
      this.expectedNext = sequence + 1;
      return "gap";
    }
    // Older than expected but not seen before: it was counted missing; it just arrived late.
    this.lateFrames += 1;
    this.missingFrames = Math.max(0, this.missingFrames - 1);
    return "late";
  }

  get stats(): AudioStreamStats {
    const elapsedMs =
      this.firstArrivalMs === null || this.lastArrivalMs === null ? 0 : this.lastArrivalMs - this.firstArrivalMs;
    return {
      framesReceived: this.framesReceived,
      bytesReceived: this.bytesReceived,
      lastSequence: this.lastSequence,
      missingFrames: this.missingFrames,
      gaps: this.gaps,
      duplicates: this.duplicates,
      lateFrames: this.lateFrames,
      // N frames span N-1 intervals.
      framesPerSecond: elapsedMs > 0 ? Math.round(((this.acceptedFrames - 1) / elapsedMs) * 1000 * 10) / 10 : 0,
      jitterMs: roundMs(this.jitterMs),
    };
  }

  /**
   * Simplified RFC 3550 jitter: an exponentially smoothed average of how far each
   * inter-arrival time deviates from the ideal 20 ms. 0 = perfectly even arrival.
   */
  private updateTiming(): void {
    const arrival = this.now();
    if (this.lastArrivalMs !== null) {
      const deviation = Math.abs(arrival - this.lastArrivalMs - this.frameDurationMs);
      this.jitterMs += (deviation - this.jitterMs) / 16;
    }
    this.firstArrivalMs ??= arrival;
    this.lastArrivalMs = arrival;
    this.acceptedFrames += 1;
  }

  private remember(sequence: number): void {
    this.recent.add(sequence);
    this.recentOrder.push(sequence);
    if (this.recentOrder.length > RECENT_WINDOW) {
      const oldest = this.recentOrder.shift();
      if (oldest !== undefined) this.recent.delete(oldest);
    }
  }
}
