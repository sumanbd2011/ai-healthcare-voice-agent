import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** The path of an upgrade request's URL; "/" when it cannot be parsed (then nothing matches it). */
export function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return "/";
  }
}

/**
 * One HTTP server, several WebSocket endpoints: routes each "upgrade" request by its exact path
 * (`/ws/v1/twilio/media` → Media Streams); everything else goes to `fallback` (the realtime
 * server, which answers unknown paths with 404).
 */
export function createUpgradeDispatcher(routes: ReadonlyMap<string, UpgradeHandler>, fallback: UpgradeHandler): UpgradeHandler {
  return (req, socket, head) => {
    // A malformed URL goes to the fallback, which rejects it.
    (routes.get(pathnameOf(req.url)) ?? fallback)(req, socket, head);
  };
}
