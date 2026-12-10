import type { SttEvent } from "../stt.types.js";
import type { DeepgramMessage, DeepgramResults } from "./deepgram-messages.js";

interface Committed {
  text: string;
  startMs: number;
  endMs: number;
  confidence: number;
}

interface OpenUtterance {
  segment: number;
  startMs: number;
  /** `is_final` pieces of this utterance so far (Deepgram finalizes long speech in pieces). */
  committed: Committed[];
}

const toMs = (seconds: number) => Math.round(seconds * 1000);

/**
 * Turns Deepgram's messages into our STT events (stt.types.ts), across reconnections:
 *
 *  - Deepgram finalizes speech in pieces (`is_final`); the utterance ends at `speech_final`
 *    (endpointing) or, as the documented fallback, at `UtteranceEnd`. Our final = all pieces joined.
 *  - Interim text = the pieces already final + the current guess, so a listener always sees the
 *    whole utterance so far.
 *  - Times restart at 0 on every new connection: `setConnectionOffset` (the audio position the new
 *    connection's first byte had) is added to everything.
 *  - Replayed audio is transcribed twice: an `is_final` piece ending at or before what is already
 *    committed is dropped (Deepgram's documented de-duplication rule).
 *
 * Pure (no timers, no sockets): the tests feed it messages and read the events.
 */
export class DeepgramResultAssembler {
  private readonly emit: (event: SttEvent) => void;
  private offsetMs = 0;
  private segments = 0;
  private open: OpenUtterance | null = null;
  /** Absolute audio position up to which Deepgram's text is final: replay starts here after a reconnect. */
  private committedEndMs = 0;

  constructor(emit: (event: SttEvent) => void) {
    this.emit = emit;
  }

  get confirmedMs(): number {
    return this.committedEndMs;
  }

  setConnectionOffset(offsetMs: number): void {
    this.offsetMs = offsetMs;
  }

  handle(message: DeepgramMessage): void {
    switch (message.type) {
      case "Results":
        this.results(message);
        return;
      case "SpeechStarted":
        this.startUtterance(this.offsetMs + toMs(message.timestamp));
        return;
      case "UtteranceEnd": {
        if (message.last_word_end < 0) return;
        const lastWordEndMs = this.offsetMs + toMs(message.last_word_end);
        // A late UtteranceEnd for an utterance speech_final already ended must not end the next one
        // (the agent would start talking while the caller is still speaking).
        if (this.open !== null && lastWordEndMs < this.open.startMs) return;
        this.endUtterance(lastWordEndMs);
        return;
      }
      case "Metadata":
      case "Error":
        return;
    }
  }

  /** The audio is over: end the open utterance with what is final (interim guesses are dropped). */
  flush(atMs: number): void {
    this.endUtterance(atMs);
  }

  private results(message: DeepgramResults): void {
    const alternative = message.channel.alternatives[0];
    const text = alternative?.transcript.trim() ?? "";
    const pieceStart = this.offsetMs + toMs(message.start);
    const pieceEnd = this.offsetMs + toMs(message.start + message.duration);
    const words = alternative?.words ?? [];
    const firstWord = words[0];
    const lastWord = words.at(-1);
    const startMs = firstWord === undefined ? pieceStart : this.offsetMs + toMs(firstWord.start);
    const endMs = lastWord === undefined ? pieceEnd : this.offsetMs + toMs(lastWord.end);
    const confidence = alternative?.confidence ?? 0;

    if (message.is_final === true) {
      if (pieceEnd <= this.committedEndMs) return; // replayed audio, already transcribed
      this.committedEndMs = pieceEnd;
      if (message.speech_final === true) {
        if (text !== "") this.startUtterance(startMs).committed.push({ text, startMs, endMs, confidence });
        this.endUtterance(pieceEnd);
      } else if (text !== "") {
        // A piece of a longer utterance is settled: show the corrected text so far (still interim for us).
        const utterance = this.startUtterance(startMs);
        utterance.committed.push({ text, startMs, endMs, confidence });
        this.emitInterim(utterance, null, startMs, endMs, confidence);
      }
      return;
    }
    if (text === "" || pieceEnd <= this.committedEndMs) return;
    this.emitInterim(this.startUtterance(startMs), text, startMs, endMs, confidence);
  }

  /** Interim text = the settled pieces + the current guess (if any). */
  private emitInterim(utterance: OpenUtterance, guess: string | null, startMs: number, endMs: number, confidence: number): void {
    const pieces = utterance.committed.map((piece) => piece.text);
    if (guess !== null) pieces.push(guess);
    this.emit({
      type: "transcript",
      segment: utterance.segment,
      isFinal: false,
      text: pieces.join(" "),
      startMs: utterance.committed[0]?.startMs ?? startMs,
      endMs,
      confidence,
    });
  }

  /** The open utterance, or a new one (speech-started) beginning at `atMs`. */
  private startUtterance(atMs: number): OpenUtterance {
    if (this.open !== null) return this.open;
    this.segments += 1;
    this.open = { segment: this.segments, startMs: atMs, committed: [] };
    this.emit({ type: "speech-started", segment: this.segments, atMs });
    return this.open;
  }

  /** Final (when any words were recognized) + utterance-end. Speech with no words ends with utterance-end only. */
  private endUtterance(atMs: number): void {
    const utterance = this.open;
    if (utterance === null) return;
    this.open = null;
    const pieces = utterance.committed;
    const first = pieces[0];
    const last = pieces.at(-1);
    if (first !== undefined && last !== undefined) {
      this.emit({
        type: "transcript",
        segment: utterance.segment,
        isFinal: true,
        text: pieces.map((piece) => piece.text).join(" "),
        startMs: first.startMs,
        endMs: last.endMs,
        confidence: Math.round((pieces.reduce((sum, piece) => sum + piece.confidence, 0) / pieces.length) * 1000) / 1000,
      });
    }
    this.emit({ type: "utterance-end", segment: utterance.segment, atMs: Math.max(atMs, last?.endMs ?? atMs) });
  }
}
