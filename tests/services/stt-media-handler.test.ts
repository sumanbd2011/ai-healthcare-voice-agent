import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";

process.env["LOG_LEVEL"] = "debug";
const { encodeMulaw, MULAW_FRAME_BYTES } = await import("../../src/modules/telephony/audio/mulaw.js");
const { MediaStreamSession } = await import("../../src/modules/telephony/media/media-stream-session.js");
const { combineHandlerFactories } = await import("../../src/modules/telephony/media/combine-handlers.js");
const { createSttHandlerFactory } = await import("../../src/modules/speech/stt/stt-media-handler.js");
const { createSimulatedSttProvider } = await import("../../src/modules/speech/stt/simulated-stt.provider.js");
type SttEvent = import("../../src/modules/speech/stt/stt.types.js").SttEvent;
type SttProvider = import("../../src/modules/speech/stt/stt.types.js").SttProvider;
type MediaStreamHandler = import("../../src/modules/telephony/media/media-stream-session.js").MediaStreamHandler;

function frame(loud: boolean): Buffer {
  const samples = new Int16Array(MULAW_FRAME_BYTES);
  if (loud) for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / 8000));
  return encodeMulaw(samples);
}
const SPEECH = frame(true);
const QUIET = frame(false);
const SECRET_LINE = "My date of birth is the fourteenth of March";

function session() {
  return new MediaStreamSession({
    callId: "call-7",
    callSid: `CA${"7".repeat(32)}`,
    streamSid: `MZ${"7".repeat(32)}`,
    socket: { bufferedAmount: 0, send: () => undefined },
    maxBufferedBytes: 1024,
  });
}

/** Frames arrive every 20 ms of wall clock, like a real call (a manual clock). */
function feeder(handler: MediaStreamHandler, clock: { now: number }) {
  return (audio: Buffer, ms: number) => {
    for (let i = 0; i < ms / 20; i += 1) {
      clock.now += 20;
      handler.onAudio?.(audio, clock.now);
    }
  };
}

describe("STT media handler", () => {
  it("one STT stream per call: frames in, events out to the listener with the call ID; latency measured from the speech's end", async () => {
    const clock = { now: 0 };
    const received: [string, SttEvent][] = [];
    const factory = createSttHandlerFactory({
      provider: createSimulatedSttProvider({ script: [SECRET_LINE] }),
      language: "en",
      onEvent: (callId, event) => received.push([callId, event]),
      now: () => clock.now,
    });
    let logs = "";
    logs = await captureOutput(async () => {
      const handler = factory(session());
      assert.ok(handler !== undefined);
      const feed = feeder(handler, clock);
      feed(SPEECH, 1000);
      feed(QUIET, 600);
      handler.onEnd?.("stop");
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.ok(received.every(([callId]) => callId === "call-7"));
    const final = received.find(([, event]) => event.type === "transcript" && event.isFinal)?.[1];
    assert.deepEqual(final && final.type === "transcript" ? [final.text, final.endMs] : [], [SECRET_LINE, 1000]);
    // The speech ended in the frame that arrived at t = 1000 ms; the final came with the frame at
    // 1500 ms (500 ms of endpointing): that wait is part of the honest latency figure.
    assert.match(logs, /"finalLatencyMedianMs":500/);
    assert.match(logs, /"finals":1/);
    assert.equal(logs.includes("fourteenth"), false, "transcript text (PHI) reached the logs");
  });

  it("a provider that throws stops transcription for that call, never the call itself", async () => {
    let opened = 0;
    const broken: SttProvider = {
      name: "simulated",
      languages: ["en"],
      open() {
        opened += 1;
        return {
          sendAudio() {
            throw new Error("boom");
          },
          finish: () => Promise.resolve(),
          close: () => undefined,
        };
      },
    };
    const logs = await captureOutput(async () => {
      const handler = createSttHandlerFactory({ provider: broken, language: "en" })(session());
      assert.doesNotThrow(() => handler?.onAudio?.(SPEECH, 0));
      assert.doesNotThrow(() => handler?.onAudio?.(SPEECH, 20));
      handler?.onEnd?.("stop");
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(opened, 1);
    assert.match(logs, /transcription stopped for this call/);
    assert.match(logs, /"errors":1/);
  });

  it("a listener that throws is logged; events keep flowing", async () => {
    let calls = 0;
    const logs = await captureOutput(async () => {
      const handler = createSttHandlerFactory({
        provider: createSimulatedSttProvider(),
        language: "en",
        onEvent: () => {
          calls += 1;
          throw new Error("listener bug");
        },
      })(session());
      const feed = feeder(handler ?? {}, { now: 0 });
      feed(SPEECH, 1000);
      feed(QUIET, 600);
    });
    assert.ok(calls > 2);
    assert.equal(logs.match(/Speech-to-text listener failed/g)?.length, 1, "logged once per call");
  });
});

describe("combineHandlerFactories", () => {
  it("calls every consumer in order; one that throws does not stop the others", async () => {
    const seen: string[] = [];
    const combined = combineHandlerFactories([
      () => ({ onAudio: () => seen.push("a.audio"), onEnd: () => seen.push("a.end") }),
      () => ({
        onAudio: () => {
          throw new Error("b is broken");
        },
        onMark: (name) => seen.push(`b.mark:${name}`),
      }),
      () => undefined,
      () => ({ onAudio: () => seen.push("c.audio") }),
    ]);
    const logs = await captureOutput(async () => {
      const handler = combined?.(session());
      handler?.onAudio?.(SPEECH, 0);
      handler?.onMark?.("m1");
      handler?.onEnd?.("stop");
    });
    assert.deepEqual(seen, ["a.audio", "c.audio", "b.mark:m1", "a.end"]);
    assert.match(logs, /Media Stream audio consumer failed/);
  });

  it("nothing to combine → undefined; one → that one", () => {
    assert.equal(combineHandlerFactories([]), undefined);
    const only = () => undefined;
    assert.equal(combineHandlerFactories([only]), only);
  });
});
