import type { RealtimeConnection } from "../realtime/realtime-connection.js";

/**
 * Who is online, per user, across ALL their connections (phone + laptop + second tab).
 * A user is online while at least one of their chat connections is open; only the
 * first connection (0 → 1) and the last disconnect (1 → 0) change their status.
 *
 * Per instance and in memory. With several server instances this becomes a shared
 * store (e.g. Redis: a set of connection IDs per user with a TTL refreshed by heartbeats).
 */
export class PresenceTracker {
  private readonly byUser = new Map<string, Set<RealtimeConnection>>();
  private readonly tracked = new WeakSet<RealtimeConnection>();

  isTracked(connection: RealtimeConnection): boolean {
    return this.tracked.has(connection);
  }

  /** Returns true if this made the user come online. */
  add(connection: RealtimeConnection): boolean {
    if (this.tracked.has(connection)) return false;
    this.tracked.add(connection);
    const userId = connection.user.id;
    let connections = this.byUser.get(userId);
    if (connections === undefined) {
      connections = new Set();
      this.byUser.set(userId, connections);
    }
    connections.add(connection);
    return connections.size === 1;
  }

  /** Returns true if this made the user go offline. */
  remove(connection: RealtimeConnection): boolean {
    const userId = connection.user.id;
    const connections = this.byUser.get(userId);
    if (connections === undefined || !connections.delete(connection)) return false;
    if (connections.size > 0) return false;
    this.byUser.delete(userId);
    return true;
  }

  isOnline(userId: string): boolean {
    return this.byUser.has(userId);
  }

  connectionsOf(userId: string): RealtimeConnection[] {
    return [...(this.byUser.get(userId) ?? [])];
  }

  get onlineUserCount(): number {
    return this.byUser.size;
  }
}
