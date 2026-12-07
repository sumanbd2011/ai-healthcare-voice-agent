/**
 * TwiML: the XML that tells Twilio what to do with a call (https://www.twilio.com/docs/voice/twiml).
 * Every value is XML-escaped: names and numbers come from callers.
 */

export const TWIML_CONTENT_TYPE = "text/xml; charset=utf-8";

const XML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

function document(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

/** Says a sentence, then ends the call (used when the voice agent can't take the call). */
export function sayAndHangup(sentence: string): string {
  return document(`<Say>${escapeXml(sentence)}</Say><Hangup/>`);
}

/**
 * Bidirectional Media Stream: Twilio opens a WebSocket to `url` (wss only, no query string) and
 * sends the caller's audio; we may send audio back. Values travel as <Parameter> elements and
 * arrive in the `start` message's customParameters. Nothing after <Connect> runs while the
 * stream is open.
 */
export function connectStream(url: string, parameters: Readonly<Record<string, string>>): string {
  if (url.includes("?")) throw new Error("A <Stream> url must not contain a query string: use parameters");
  const params = Object.entries(parameters)
    .map(([name, value]) => `<Parameter name="${escapeXml(name)}" value="${escapeXml(value)}"/>`)
    .join("");
  return document(`<Connect><Stream url="${escapeXml(url)}">${params}</Stream></Connect>`);
}
