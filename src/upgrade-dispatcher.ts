import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * One HTTP server, several WebSocket endpoints: routes each "upgrade" request by its exact path
 * (`/ws/v1/twilio/media` → Media Streams); everything else goes to `fallback` (the realtime
 * server, which answers unknown paths with 404).
 */
export function createUpgradeDispatcher(routes: ReadonlyMap<string, UpgradeHandler>, fallback: UpgradeHandler): UpgradeHandler {
  return (req, socket, head) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      // A malformed URL goes to the fallback, which rejects it.
    }
    (routes.get(pathname) ?? fallback)(req, socket, head);
  };
}
