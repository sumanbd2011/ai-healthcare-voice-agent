import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";

import { captureOutput } from "../helpers/capture-output.js";
import { startFakeDeepgram } from "../helpers/fake-deepgram.js";
import { startFakeWhisper, whisperAnswer } from "../helpers/fake-whisper.js";
import { request } from "../helpers/http.js";
import { PRODUCTION_ENV } from "../helpers/production-env.js";
import { asUser, startRealtimeTestServer, type RealtimeTestServer } from "../helpers/realtime-server.js";

const { getLoggableConfig, loadConfig } = await import("../../src/config/index.js");
const { ConfigValidationError } = await import("../../src/config/env-reader.js");
const { createDependencies } = await import("../../src/dependencies.js");
const { createSimulatedSttProvider } = await import("../../src/modules/speech/stt/simulated-stt.provider.js");
const { TwilioWebhookSimulator, fakeSid } = await import("../../src/modules/telephony/simulator/twilio-webhook-simulator.js");
const { TwilioMediaSimulator } = await import("../../src/modules/telephony/simulator/twilio-media-simulator.js");
const { readConnectStream } = await import("../../src/modules/telephony/simulator/twiml-reader.js");
const { CALLER_AUDIO_FIXTURE } = await import("../../src/modules/telephony/simulator/synthetic-audio.js");
const { parseWav, readTelephoneWav } = await import("../../src/modules/telephony/audio/wav.js");
type SttEvent = import("../../src/modules/speech/stt/stt.types.js").SttEvent;
type SttProvider = import("../../src/modules/speech/stt/stt.types.js").SttProvider;

const ACCOUNT_SID = `AC${"5".repeat(32)}`;
const AUTH_TOKEN = "test-twilio-auth-token-stt-pipeline-0123";
const PUBLIC_BASE_URL = "https://clinic-stt.ngrok-free.app";
const audio = readTelephoneWav(await readFile(CALLER_AUDIO_FIXTURE));

const issues = (env: Record<string, string>): string[] => {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigValidationError) return [...error.issues];
    throw error;
  }
};

describe("STT configuration (STT_PROVIDER, STT_LANGUAGE)", () => {
  it("simulated by default in development and test, none in production; simulated is refused in production", () => {
    assert.deepEqual(loadConfig({ NODE_ENV: "development" }).speech.stt, { provider: "simulated", language: "en" });
    assert.equal(loadConfig({ NODE_ENV: "test" }).speech.stt.provider, "simulated");
    assert.equal(loadConfig({ ...PRODUCTION_ENV }).speech.stt.provider, "none");
    assert.ok(issues({ ...PRODUCTION_ENV, STT_PROVIDER: "simulated" }).some((issue) => issue.includes("STT_PROVIDER=simulated")));
  });

  it("STT_PROVIDER=deepgram needs DEEPGRAM_API_KEY; the key is never loggable; production needs wss://", () => {
    const deepgram = { NODE_ENV: "development", STT_PROVIDER: "deepgram" };
    assert.ok(issues(deepgram).some((issue) => issue.includes("DEEPGRAM_API_KEY is required")));
    assert.ok(issues({ ...deepgram, DEEPGRAM_API_KEY: "too-short" }).some((issue) => issue.includes("DEEPGRAM_API_KEY")));
    const key = "dg-test-key-0123456789abcdef0123";
    const loaded = loadConfig({ ...deepgram, DEEPGRAM_API_KEY: key });
    assert.deepEqual(loaded.speech.deepgram, {
      apiKey: key,
      model: "nova-3",
      listenUrl: "wss://api.deepgram.com/v1/listen",
      endpointingMs: 300,
      utteranceEndMs: 1000,
    });
    const loggable = JSON.stringify(getLoggableConfig(loaded));
    assert.ok(!loggable.includes(key));
    assert.ok(loggable.includes('"deepgram":{"model":"nova-3","host":"api.deepgram.com"}'));
    assert.equal(loadConfig({ NODE_ENV: "development" }).speech.deepgram, null);

    assert.ok(issues({ ...deepgram, DEEPGRAM_API_KEY: key, DEEPGRAM_UTTERANCE_END_MS: "500" }).some((issue) => issue.includes("DEEPGRAM_UTTERANCE_END_MS")));
    assert.ok(issues({ ...deepgram, DEEPGRAM_API_KEY: key, DEEPGRAM_MODEL: "Nova 3" }).some((issue) => issue.includes("DEEPGRAM_MODEL")));
    assert.ok(issues({ ...deepgram, DEEPGRAM_API_KEY: key, DEEPGRAM_LISTEN_URL: "https://api.deepgram.com/v1/listen" }).some((issue) => issue.includes("DEEPGRAM_LISTEN_URL")));
    assert.ok(issues({ ...deepgram, DEEPGRAM_API_KEY: key, DEEPGRAM_LISTEN_URL: "wss://api.deepgram.com/v1/listen?model=x" }).some((issue) => issue.includes("DEEPGRAM_LISTEN_URL")));
    assert.deepEqual(issues({ ...deepgram, DEEPGRAM_API_KEY: key, DEEPGRAM_LISTEN_URL: "ws://127.0.0.1:9/v1/listen" }), []);
    const production = { ...PRODUCTION_ENV, STT_PROVIDER: "deepgram", DEEPGRAM_API_KEY: key };
    assert.deepEqual(issues(production), []);
    assert.ok(issues({ ...production, DEEPGRAM_LISTEN_URL: "ws://127.0.0.1:9/v1/listen" }).some((issue) => issue.includes("DEEPGRAM_LISTEN_URL")));
    assert.equal(createDependencies(loaded).sttProvider?.name, "deepgram");
  });

  it("STT_PROVIDER=local: whisper-server URL (http only to loopback: call audio is PHI), timings, loggable host; allowed in production", () => {
    const local = { NODE_ENV: "development", STT_PROVIDER: "local" };
    const loaded = loadConfig(local);
    assert.deepEqual(loaded.speech.local, { url: "http://127.0.0.1:8178/inference", timeoutMs: 15_000, endpointingMs: 500, maxUtteranceMs: 10_000 });
    assert.equal(loadConfig({ NODE_ENV: "development" }).speech.local, null);
    const loggable = getLoggableConfig(loaded)["speech"] as Record<string, unknown>;
    assert.deepEqual(loggable["local"], { host: "127.0.0.1:8178", endpointingMs: 500, maxUtteranceMs: 10_000 });

    for (const url of ["http://localhost:9000/inference", "http://[::1]:8178/inference", "https://stt.internal.example/inference"]) {
      assert.deepEqual(issues({ ...local, LOCAL_STT_URL: url }), [], url);
    }
    for (const url of ["http://10.0.0.5:8178/inference", "http://stt.example/inference", "ftp://127.0.0.1/x", "http://127.0.0.1:8178/inference?x=1", "http://user:pw@127.0.0.1:8178/inference", "not a url"]) {
      assert.ok(issues({ ...local, LOCAL_STT_URL: url }).some((issue) => issue.includes("LOCAL_STT_URL")), url);
    }
    assert.ok(issues({ ...local, LOCAL_STT_ENDPOINTING_MS: "100" }).some((issue) => issue.includes("LOCAL_STT_ENDPOINTING_MS")));
    assert.ok(issues({ ...local, LOCAL_STT_MAX_UTTERANCE_MS: "60000" }).some((issue) => issue.includes("LOCAL_STT_MAX_UTTERANCE_MS")));
    assert.ok(issues({ ...local, LOCAL_STT_TIMEOUT_MS: "500" }).some((issue) => issue.includes("LOCAL_STT_TIMEOUT_MS")));
    assert.ok(issues({ ...local, STT_LANGUAGE: "bn" }).some((issue) => issue.includes('"bn" is not supported by STT_PROVIDER=local')));
    assert.deepEqual(issues({ ...PRODUCTION_ENV, STT_PROVIDER: "local" }), []);

    const deps = createDependencies(loaded);
    assert.equal(deps.sttProvider?.name, "local");
    assert.deepEqual(
      deps.healthChecks.map((check) => check.name),
      ["speech-to-text"],
    );
    assert.deepEqual(createDependencies(loadConfig({ NODE_ENV: "development" })).healthChecks, []);
  });

  it("STT_LANGUAGE is a BCP 47 tag the provider supports (D9: English now)", () => {
    assert.ok(issues({ NODE_ENV: "development", STT_LANGUAGE: "english" }).some((issue) => issue.includes("BCP 47")));
    assert.ok(issues({ NODE_ENV: "development", STT_LANGUAGE: "bn" }).some((issue) => issue.includes('"bn" is not supported by STT_PROVIDER=simulated')));
    assert.deepEqual(issues({ NODE_ENV: "development", STT_PROVIDER: "none", STT_LANGUAGE: "bn" }), []);
    const loggable = getLoggableConfig(loadConfig({ NODE_ENV: "development" }));
    assert.deepEqual(loggable["speech"], { sttProvider: "simulated", sttLanguage: "en", transcriptRedaction: "standard", transcriptRetentionDays: 30 });
  });

  it("TRANSCRIPT_REDACTION (standard | strict) and TRANSCRIPT_RETENTION_DAYS (1–3650, default 30; decision D11)", () => {
    assert.deepEqual(loadConfig({ NODE_ENV: "development" }).speech.transcripts, { redaction: "standard", retentionDays: 30 });
    assert.deepEqual(loadConfig({ ...PRODUCTION_ENV, TRANSCRIPT_REDACTION: "strict", TRANSCRIPT_RETENTION_DAYS: "7" }).speech.transcripts, {
      redaction: "strict",
      retentionDays: 7,
    });
    assert.ok(issues({ NODE_ENV: "development", TRANSCRIPT_REDACTION: "none" }).some((issue) => issue.includes("TRANSCRIPT_REDACTION")));
    assert.ok(issues({ NODE_ENV: "development", TRANSCRIPT_RETENTION_DAYS: "0" }).some((issue) => issue.includes("TRANSCRIPT_RETENTION_DAYS")));
  });

  it("the composition root builds the provider from the config (none → null)", () => {
    assert.equal(createDependencies(loadConfig({ NODE_ENV: "development" })).sttProvider?.name, "simulated");
    assert.equal(createDependencies(loadConfig({ NODE_ENV: "development", STT_PROVIDER: "none" })).sttProvider, null);
  });
});

/** The simulated provider, recording what reaches it and what it says, per call. */
function recordingProvider() {
  const calls = new Map<string, { frames: number; events: SttEvent[]; finished: boolean; language: string }>();
  const inner = createSimulatedSttProvider();
  const provider: SttProvider = {
    name: "simulated",
    languages: inner.languages,
    open(options, onEvent) {
      const record = { frames: 0, events: [] as SttEvent[], finished: false, language: options.language };
      calls.set(options.callId, record);
      const stream = inner.open(options, (event) => {
        record.events.push(event);
        onEvent(event);
      });
      return {
        sendAudio(frame) {
          record.frames += 1;
          stream.sendAudio(frame);
        },
        async finish() {
          await stream.finish();
          record.finished = true;
        },
        close: () => {
          stream.close();
        },
      };
    },
  };
  return { provider, calls };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  // The stream's end is processed after the socket closes: poll briefly (bounded, no duration asserted).
  for (let waited = 0; waited < 5000 && !predicate(); waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate());
}

describe("STT on a call: the Media Stream hook feeds it, for Twilio calls and local voice tests alike", () => {
  const recorder = recordingProvider();
  let server: RealtimeTestServer;

  before(async () => {
    server = await startRealtimeTestServer({
      env: { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, DEV_MEDIA_ECHO: "false" },
      overrides: { sttProvider: recorder.provider },
    });
  });
  after(() => server.close());

  it("a Twilio call: every inbound frame reaches the STT stream, which ends with a final + utterance-end", async () => {
    const hooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
    const call = { callSid: fakeSid("CA"), from: "+15555550162", to: "+15555550100" };
    const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
    assert.ok(stream !== null);
    const sim = await TwilioMediaSimulator.connect({
      targetUrl: server.mediaUrl,
      streamUrl: stream.url,
      accountSid: ACCOUNT_SID,
      authToken: AUTH_TOKEN,
      callSid: call.callSid,
      customParameters: stream.parameters,
    });
    await sim.run(audio);
    const callId = stream.parameters["callId"] ?? "";
    await waitFor(() => recorder.calls.get(callId)?.finished === true);
    const record = recorder.calls.get(callId);
    assert.equal(record?.frames, 200);
    assert.equal(record?.language, "en");
    const types = record?.events.map((event) => event.type) ?? [];
    assert.equal(types[0], "speech-started");
    assert.deepEqual(types.slice(-2), ["transcript", "utterance-end"]);
  });

  it("a local voice test call: the same hook, the same STT", async () => {
    const created = await request(`${server.api}/telephony/voice-test/calls`, { method: "POST", headers: asUser("reception-1", "staff") });
    const call = created.body.data as { callId: string; callSid: string; accountSid: string; streamToken: string; mediaPath: string };
    const ticket = await server.issueTicket("reception-1", "staff");
    const sim = await TwilioMediaSimulator.connect({
      targetUrl: `${server.origin.replace("http:", "ws:")}${call.mediaPath}?ticket=${ticket}`,
      streamUrl: "unused",
      accountSid: call.accountSid,
      authToken: "unused",
      callSid: call.callSid,
      customParameters: { callId: call.callId, streamToken: call.streamToken },
      signatureOverride: "",
    });
    await sim.run(audio);
    await waitFor(() => recorder.calls.get(call.callId)?.finished === true);
    assert.equal(recorder.calls.get(call.callId)?.frames, 200);
    assert.ok(recorder.calls.get(call.callId)?.events.some((event) => event.type === "transcript" && event.isFinal));
  });
});

describe("STT_PROVIDER=deepgram on a call (fake Deepgram server, no account)", () => {
  it("the call's audio reaches Deepgram byte for byte; its results count; the call end sends CloseStream; no key or text in the logs", async () => {
    const deepgram = await startFakeDeepgram();
    const key = "dg-pipeline-key-0123456789abcdef";
    let server: RealtimeTestServer | undefined;
    try {
      const output = await captureOutput(async (captured) => {
        server = await startRealtimeTestServer({
          env: {
            TWILIO_ACCOUNT_SID: ACCOUNT_SID,
            TWILIO_AUTH_TOKEN: AUTH_TOKEN,
            PUBLIC_BASE_URL,
            DEV_MEDIA_ECHO: "false",
            STT_PROVIDER: "deepgram",
            DEEPGRAM_API_KEY: key,
            DEEPGRAM_LISTEN_URL: deepgram.url,
            LOG_LEVEL: "debug",
          },
        });
        const provider = server.deps.sttProvider;
        assert.equal(provider?.name, "deepgram");
        const hooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
        const call = { callSid: fakeSid("CA"), from: "+15555550163", to: "+15555550100" };
        const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
        assert.ok(stream !== null);
        const sim = await TwilioMediaSimulator.connect({
          targetUrl: server.mediaUrl,
          streamUrl: stream.url,
          accountSid: ACCOUNT_SID,
          authToken: AUTH_TOKEN,
          callSid: call.callSid,
          customParameters: stream.parameters,
        });
        sim.sendConnected();
        sim.sendStart(); // the STT stream (and its Deepgram connection) opens at "start"
        const connection = await deepgram.connection(1);
        assert.equal(connection.authorization, `Token ${key}`);
        assert.equal(connection.query.get("language"), "en");
        connection.send({ type: "SpeechStarted", timestamp: 0.3 });
        connection.send({
          type: "Results",
          start: 0,
          duration: 1.2,
          is_final: true,
          speech_final: true,
          channel: { alternatives: [{ transcript: "Fixture words.", confidence: 0.9, words: [{ word: "fixture", start: 0.3, end: 1, confidence: 0.9 }] }] },
        });
        await sim.playAudio(audio);
        sim.sendStop();
        await waitFor(() => connection.controls.some((control) => control.type === "CloseStream"));
        assert.deepEqual(connection.audio(), audio);
        assert.equal(await connection.closed, 1000);
        // The "finished" line is logged once finish() has resolved: wait for it inside the capture.
        await waitFor(() => captured().includes("Speech-to-text finished"));
        await sim.close();
      });
      assert.ok(!output.includes(key), "the Deepgram key never reaches the logs");
      assert.ok(!output.includes("Fixture words"), "transcript text never reaches the logs");
      const finished = output.split(/\r?\n/).find((line) => line.includes("Speech-to-text finished"));
      assert.ok(finished?.includes('"provider":"deepgram"') && finished.includes('"utterances":1') && finished.includes('"finals":1'), finished);
    } finally {
      await server?.close();
      await deepgram.close();
    }
  });
});

describe("STT_PROVIDER=local on a call (fake whisper-server)", () => {
  it("each utterance of the call goes to whisper as a 16 kHz WAV; the final is stored and readable; /health/ready follows the server; no text in the logs", async () => {
    const whisper = await startFakeWhisper();
    let server: RealtimeTestServer | undefined;
    try {
      const output = await captureOutput(async (captured) => {
        server = await startRealtimeTestServer({
          env: {
            TWILIO_ACCOUNT_SID: ACCOUNT_SID,
            TWILIO_AUTH_TOKEN: AUTH_TOKEN,
            PUBLIC_BASE_URL,
            DEV_MEDIA_ECHO: "false",
            STT_PROVIDER: "local",
            LOCAL_STT_URL: whisper.url,
            LOG_LEVEL: "debug",
          },
        });
        assert.equal(server.deps.sttProvider?.name, "local");
        const ready = await request(`${server.api}/health/ready`);
        assert.equal(ready.status, 200);
        assert.equal(ready.body.data.checks["speech-to-text"].status, "up");

        whisper.reply(whisperAnswer("Fixture words for the local test.", 0.8));
        const hooks = new TwilioWebhookSimulator({ targetBaseUrl: server.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
        const call = { callSid: fakeSid("CA"), from: "+15555550164", to: "+15555550100" };
        const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
        assert.ok(stream !== null);
        const sim = await TwilioMediaSimulator.connect({
          targetUrl: server.mediaUrl,
          streamUrl: stream.url,
          accountSid: ACCOUNT_SID,
          authToken: AUTH_TOKEN,
          callSid: call.callSid,
          customParameters: stream.parameters,
        });
        await sim.run(audio);
        await waitFor(() => captured().includes("Speech-to-text finished"));
        await server.deps.transcriptService.settle();

        assert.ok(whisper.requests.length >= 1);
        for (const sent of whisper.requests) {
          assert.equal(sent.fields["response_format"], "verbose_json");
          const wav = parseWav(sent.file);
          assert.deepEqual([wav.format, wav.sampleRate, wav.channels], ["pcm16", 16_000, 1]);
        }
        const callId = stream.parameters["callId"] ?? "";
        const read = await request(`${server.api}/calls/${callId}/transcript`, { headers: asUser("reception-1", "staff") });
        assert.equal(read.status, 200);
        const [segment] = read.body.data.items as { sequence: number; speaker: string; text: string; confidence: number }[];
        assert.deepEqual([segment?.sequence, segment?.speaker, segment?.text], [1, "caller", "Fixture words for the local test."]);
        assert.ok(Math.abs((segment?.confidence ?? 0) - 0.8) < 1e-6);

        whisper.setHealth(503);
        const down = await request(`${server.api}/health/ready`);
        assert.equal(down.status, 503);
        assert.deepEqual(
          [down.body.error.details.checks["speech-to-text"].status, down.body.error.details.checks["speech-to-text"].reason],
          ["down", "HTTP_503"],
        );
        await sim.close();
      });
      assert.ok(!output.includes("Fixture words"), "transcript text never reaches the logs");
      const finished = output.split(/\r?\n/).find((line) => line.includes("Speech-to-text finished"));
      assert.ok(finished?.includes('"provider":"local"') && finished.includes('"finals":1'), finished);
    } finally {
      await server?.close();
      await whisper.close();
    }
  });

  it("a slow whisper: the call is reported ended only once its last sentence is stored (the dashboard reads it then)", async () => {
    const whisper = await startFakeWhisper();
    let server: RealtimeTestServer | undefined;
    try {
      server = await startRealtimeTestServer({
        env: { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN, PUBLIC_BASE_URL, DEV_MEDIA_ECHO: "false", STT_PROVIDER: "local", LOCAL_STT_URL: whisper.url },
      });
      const started = server;
      const live = await started.connectAs("reception-1", "staff");
      live.send({ type: "subscribe", id: "live", payload: { channel: "calls.live" } });
      await live.next("subscribed");
      // Still transcribing when the caller hangs up.
      whisper.reply({ ...whisperAnswer("The last sentence of the call."), delayMs: 400 });
      const hooks = new TwilioWebhookSimulator({ targetBaseUrl: started.origin, publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
      const call = { callSid: fakeSid("CA"), from: "+15555550165", to: "+15555550100" };
      const stream = readConnectStream((await hooks.incomingCall(call, "/api/v1/telephony/twilio/voice")).body);
      assert.ok(stream !== null);
      const sim = await TwilioMediaSimulator.connect({
        targetUrl: started.mediaUrl,
        streamUrl: stream.url,
        accountSid: ACCOUNT_SID,
        authToken: AUTH_TOKEN,
        callSid: call.callSid,
        customParameters: stream.parameters,
      });
      await sim.run(audio);
      for (;;) {
        const message = await live.next("channel.message", 5000);
        const update = message.payload.data.call as { callSid: string; status: string };
        if (update.callSid === call.callSid && update.status === "completed") break;
      }
      // Right when "completed" arrives, no settle(): the transcript is already whole.
      const read = await request(`${started.api}/calls/${stream.parameters["callId"] ?? ""}/transcript`, { headers: asUser("reception-1", "staff") });
      assert.deepEqual(
        (read.body.data.items as { text: string }[]).map((item) => item.text),
        ["The last sentence of the call."],
      );
      await live.dispose();
      await sim.close();
    } finally {
      await server?.close();
      await whisper.close();
    }
  });
});
