import { AppError } from "../../utils/app-error.js";
import { MAX_CHANNELS_PER_CONNECTION } from "./realtime.constants.js";
import type { ConnectionSummary, RealtimeConnection } from "./realtime-connection.js";
import type { ServerMessage } from "./realtime.schemas.js";

/**
 * Registry of live connections on THIS server instance, plus channel subscriptions.
 * With several instances, `broadcast` would also publish to a shared bus (Redis
 * pub/sub) so subscribers connected to other instances receive the message too.
 */
export class ConnectionManager {
  private readonly connections = new Map<string, RealtimeConnection>();
  private readonly channels = new Map<string, Set<RealtimeConnection>>();

  add(connection: RealtimeConnection): void {
    this.connections.set(connection.id, connection);
  }

  remove(connection: RealtimeConnection): void {
    for (const channel of connection.channels) this.unsubscribe(connection, channel);
    this.connections.delete(connection.id);
  }

  get(connectionId: string): RealtimeConnection | undefined {
    return this.connections.get(connectionId);
  }

  get size(): number {
    return this.connections.size;
  }

  all(): RealtimeConnection[] {
    return [...this.connections.values()];
  }

  subscribe(connection: RealtimeConnection, channel: string): void {
    if (!connection.channels.has(channel) && connection.channels.size >= MAX_CHANNELS_PER_CONNECTION) {
      throw AppError.badRequest(`A connection may subscribe to at most ${MAX_CHANNELS_PER_CONNECTION} channels`);
    }
    connection.channels.add(channel);
    let subscribers = this.channels.get(channel);
    if (subscribers === undefined) {
      subscribers = new Set();
      this.channels.set(channel, subscribers);
    }
    subscribers.add(connection);
  }

  unsubscribe(connection: RealtimeConnection, channel: string): void {
    connection.channels.delete(channel);
    const subscribers = this.channels.get(channel);
    subscribers?.delete(connection);
    if (subscribers?.size === 0) this.channels.delete(channel);
  }

  /** Connections currently subscribed to `channel` (a snapshot). */
  subscribers(channel: string): RealtimeConnection[] {
    return [...(this.channels.get(channel) ?? [])];
  }

  /** Sends to every subscriber. Serialized once; skipped for clients that are behind. Returns deliveries. */
  broadcast(channel: string, data: unknown): number {
    const subscribers = this.channels.get(channel);
    if (subscribers === undefined) return 0;

    const message: ServerMessage = {
      type: "channel.message",
      payload: { channel, data, publishedAt: new Date().toISOString() },
    };
    const text = JSON.stringify(message);
    let delivered = 0;
    for (const connection of subscribers) {
      if (connection.sendText(text, { droppable: true })) delivered += 1;
    }
    return delivered;
  }

  summaries(): ConnectionSummary[] {
    return this.all().map((connection) => connection.summary());
  }

  channelSummaries(): { channel: string; subscribers: number }[] {
    return [...this.channels].map(([channel, subscribers]) => ({ channel, subscribers: subscribers.size }));
  }
}
