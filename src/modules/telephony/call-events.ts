import { CALLS_LIVE_CHANNEL } from "../realtime/channel-authorization.js";
import type { ConnectionManager } from "../realtime/connection-manager.js";
import { toCallResponse } from "./call.mapper.js";
import type { CallChangeListener } from "./call.service.js";

/**
 * Publishes every call change on the staff-only `calls.live` channel as
 * `{ event: "call.updated", call: CallResponse }`: the same masked DTO as GET /calls, so a phone
 * number never travels in full. Broadcasts are droppable (a slow client skips one): clients
 * re-read GET /calls?state=active after (re)subscribing.
 */
export function createCallEventBroadcaster(connections: Pick<ConnectionManager, "broadcast">): CallChangeListener {
  return (call) => {
    connections.broadcast(CALLS_LIVE_CHANNEL, { event: "call.updated", call: toCallResponse(call) });
  };
}
