/**
 * Reads the <Connect><Stream> out of a TwiML answer, the way Twilio would: the stream URL and the
 * <Parameter> name/value pairs (which Twilio passes on in the `start` message's customParameters).
 * Only what our own TwiML builder produces; not a general XML parser.
 */
export interface ConnectStreamInstruction {
  url: string;
  parameters: Record<string, string>;
}

const XML_UNESCAPES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
const unescapeXml = (value: string) => value.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_UNESCAPES[entity] ?? entity);

export function readConnectStream(twiml: string): ConnectStreamInstruction | null {
  const stream = /<Connect><Stream url="([^"]*)">(.*?)<\/Stream><\/Connect>/s.exec(twiml);
  if (stream === null) return null;
  const parameters: Record<string, string> = {};
  for (const match of (stream[2] ?? "").matchAll(/<Parameter name="([^"]*)" value="([^"]*)"\/>/g)) {
    parameters[unescapeXml(match[1] ?? "")] = unescapeXml(match[2] ?? "");
  }
  return { url: unescapeXml(stream[1] ?? ""), parameters };
}
