import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkTwilioSignature,
  parseFormParams,
  signatureUrlCandidates,
  twilioSignature,
  twilioSigningString,
} from "../../src/modules/telephony/twilio-signature.js";
import { connectStream, escapeXml, sayAndHangup } from "../../src/modules/telephony/twiml.js";
import { maskPhone } from "../../src/utils/mask-phone.js";
import { REDACTED, redactSensitive } from "../../src/utils/redact.js";

/** Twilio's documented example (docs/usage/security, "Validating requests are coming from Twilio"). */
const DOC_TOKEN = "12345";
const DOC_URL = "https://example.com/myapp.php?foo=1&bar=2";
const DOC_PARAMS = [
  ["CallSid", "CA1234567890ABCDE"],
  ["Caller", "+14158675310"],
  ["Digits", "1234"],
  ["From", "+14158675310"],
  ["To", "+18005551212"],
] as const;
const DOC_SIGNATURE = "L/OH5YylLD5NRKLltdqwSvS0BnU=";

describe("Twilio signature (HMAC-SHA1 over URL + sorted params)", () => {
  it("reproduces Twilio's documented example exactly", () => {
    assert.equal(
      twilioSigningString(DOC_URL, DOC_PARAMS),
      "https://example.com/myapp.php?foo=1&bar=2CallSidCA1234567890ABCDECaller+14158675310Digits1234From+14158675310To+18005551212",
    );
    assert.equal(twilioSignature(DOC_TOKEN, DOC_URL, DOC_PARAMS), DOC_SIGNATURE);
    assert.deepEqual(checkTwilioSignature(DOC_TOKEN, DOC_SIGNATURE, DOC_URL, DOC_PARAMS), { valid: true, matchedUrl: DOC_URL });
  });

  it("sorts parameters itself: the order they arrive in does not matter", () => {
    assert.equal(twilioSignature(DOC_TOKEN, DOC_URL, [...DOC_PARAMS].reverse()), DOC_SIGNATURE);
  });

  it("sorts case-sensitively (uppercase before lowercase) and handles repeated names like twilio-node", () => {
    assert.equal(twilioSigningString("u", [["b", "1"], ["B", "2"], ["a", "3"]]), "uB2a3b1");
    // Repeated name: values de-duplicated and sorted, each appended as name + value.
    assert.equal(twilioSigningString("u", [["X", "2"], ["X", "1"], ["X", "2"]]), "uX1X2");
  });

  it("parses form bodies exactly: percent-decoding and + as space (Twilio signs decoded values)", () => {
    const params = parseFormParams("From=%2B14158675310&CallerName=Jane+Doe&Empty=");
    assert.deepEqual(params, [["From", "+14158675310"], ["CallerName", "Jane Doe"], ["Empty", ""]]);
  });

  it("rejects a tampered parameter, an added or removed parameter, another URL, another token, or no header", () => {
    const check = (signature: string | undefined, url = DOC_URL, params: readonly (readonly [string, string])[] = DOC_PARAMS, token = DOC_TOKEN) =>
      checkTwilioSignature(token, signature, url, params).valid;
    assert.equal(check(DOC_SIGNATURE, DOC_URL, DOC_PARAMS.map(([n, v]) => [n, n === "Digits" ? "9999" : v] as const)), false);
    assert.equal(check(DOC_SIGNATURE, DOC_URL, [...DOC_PARAMS, ["Extra", "1"]]), false);
    assert.equal(check(DOC_SIGNATURE, DOC_URL, DOC_PARAMS.slice(1)), false);
    assert.equal(check(DOC_SIGNATURE, "https://example.com/myapp.php?foo=1&bar=3"), false);
    assert.equal(check(DOC_SIGNATURE, "https://evil.example/myapp.php?foo=1&bar=2"), false);
    assert.equal(check(DOC_SIGNATURE, DOC_URL, DOC_PARAMS, "54321"), false);
    assert.deepEqual(checkTwilioSignature(DOC_TOKEN, undefined, DOC_URL, DOC_PARAMS), { valid: false, reason: "missing-signature" });
    assert.deepEqual(checkTwilioSignature(DOC_TOKEN, "", DOC_URL, DOC_PARAMS), { valid: false, reason: "missing-signature" });
  });

  it("accepts the URL with or without the default port, as Twilio and twilio-node do", () => {
    const withPort = "https://example.com:443/myapp.php?foo=1&bar=2";
    assert.ok(checkTwilioSignature(DOC_TOKEN, twilioSignature(DOC_TOKEN, withPort, DOC_PARAMS), DOC_URL, DOC_PARAMS).valid);
    assert.ok(checkTwilioSignature(DOC_TOKEN, DOC_SIGNATURE, withPort, DOC_PARAMS).valid);
    // Like twilio-node's removePort, any port may be dropped (the host and path still have to match).
    assert.ok(checkTwilioSignature(DOC_TOKEN, DOC_SIGNATURE, "https://example.com:8443/myapp.php?foo=1&bar=2", DOC_PARAMS).valid);
    assert.equal(checkTwilioSignature(DOC_TOKEN, DOC_SIGNATURE, "https://example.com:8443/other.php?foo=1&bar=2", DOC_PARAMS).valid, false);
    assert.deepEqual(signatureUrlCandidates("http://localhost:3000/a"), ["http://localhost:3000/a", "http://localhost/a"]);
  });

  it("WebSocket handshakes: also the https spelling and a trailing slash", () => {
    const candidates = signatureUrlCandidates("wss://clinic.example/ws/v1/twilio/media", { websocket: true });
    for (const url of ["wss://clinic.example/ws/v1/twilio/media", "wss://clinic.example/ws/v1/twilio/media/", "https://clinic.example/ws/v1/twilio/media", "wss://clinic.example:443/ws/v1/twilio/media"]) {
      assert.ok(candidates.includes(url), url);
    }
    const signed = twilioSignature(DOC_TOKEN, "wss://clinic.example/ws/v1/twilio/media/");
    assert.deepEqual(checkTwilioSignature(DOC_TOKEN, signed, "wss://clinic.example/ws/v1/twilio/media", [], { websocket: true }), {
      valid: true,
      matchedUrl: "wss://clinic.example/ws/v1/twilio/media/",
    });
    // Plain HTTP webhooks do not get these extra spellings.
    assert.equal(checkTwilioSignature(DOC_TOKEN, signed, "wss://clinic.example/ws/v1/twilio/media", []).valid, false);
  });
});

describe("TwiML", () => {
  it("escapes every value and refuses a query string in a <Stream> url", () => {
    assert.equal(escapeXml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&apos;");
    assert.equal(sayAndHangup("Bye & <thanks>"), '<?xml version="1.0" encoding="UTF-8"?><Response><Say>Bye &amp; &lt;thanks&gt;</Say><Hangup/></Response>');
    assert.equal(
      connectStream("wss://clinic.example/ws/v1/twilio/media", { callId: 'a"b' }),
      '<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://clinic.example/ws/v1/twilio/media"><Parameter name="callId" value="a&quot;b"/></Stream></Connect></Response>',
    );
    assert.throws(() => connectStream("wss://clinic.example/media?token=1", {}), /query string/);
  });
});

describe("maskPhone", () => {
  it("keeps only the last 4 digits (and hides the length)", () => {
    assert.equal(maskPhone("+8801712345678"), "***5678");
    assert.equal(maskPhone("+15555550123"), "***0123");
    assert.equal(maskPhone("+1 (555) 555-0123"), "***0123");
    assert.equal(maskPhone("123"), "***");
    assert.equal(maskPhone("client:alice"), "client:***");
    assert.equal(maskPhone(""), "");
    assert.equal(maskPhone(null), "");
  });
});

describe("Log redaction of Twilio caller fields", () => {
  it("redacts From / To / Caller / Called / ForwardedFrom / CallerName whatever their case; keeps IDs and masked values", () => {
    assert.deepEqual(
      redactSensitive({ From: "+15555550123", to: "+15555550100", Caller: "x", called: "y", ForwardedFrom: "z", CallerName: "Jane", callSid: "CA1", fromMasked: "***0123" }),
      { From: REDACTED, to: REDACTED, Caller: REDACTED, called: REDACTED, ForwardedFrom: REDACTED, CallerName: REDACTED, callSid: "CA1", fromMasked: "***0123" },
    );
  });
});
