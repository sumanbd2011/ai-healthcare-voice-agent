import { createHash, randomBytes } from "node:crypto";

import type { AuthenticatedUser } from "../../interfaces/auth.interface.js";
import type { ExpiringStore } from "../../interfaces/maintenance.interface.js";
import { AppError } from "../../utils/app-error.js";

/**
 * One-time WebSocket tickets.
 *
 * Browsers can't set headers on a WebSocket upgrade, so the credential has to travel
 * in the URL (`/ws/v1/realtime?ticket=...`). URLs leak: proxy/access logs, browser
 * history, Referer headers, crash reports. A long-lived token there would be a stolen
 * session. A ticket limits the damage: it is random, bound to one user, valid for
 * seconds, and deleted the first time it is used, so a leaked copy is almost always
 * already worthless.
 */
export interface IssuedTicket {
  readonly ticket: string;
  readonly expiresAt: Date;
}

/**
 * Storage contract: in memory (one instance) or SQL Server (dbo.RealtimeTickets, shared by
 * every instance). Redis would be SET with EX + GETDEL.
 * tests/contracts/expiring-stores.contract.ts proves the implementations behave the same.
 */
export interface RealtimeTicketStore extends ExpiringStore {
  issue(user: AuthenticatedUser, ttlMs: number): Promise<IssuedTicket>;
  /** Deletes the ticket and returns its user. Unknown, expired or already used → null. */
  consume(ticket: string): Promise<AuthenticatedUser | null>;
}

/** Upper bound on outstanding tickets, so issuing can't exhaust memory or fill the table. */
export const DEFAULT_MAX_TICKETS = 10_000;

const TICKET_PREFIX = "rt_";
/** "rt_" + 32 random bytes in base64url (256 bits: unguessable). */
export const TICKET_PATTERN = /^rt_[A-Za-z0-9_-]{43}$/;

/** A new random ticket. */
export function generateTicket(): string {
  return TICKET_PREFIX + randomBytes(32).toString("base64url");
}

/**
 * Only a hash is stored, so a memory dump, a debug print or a database backup never contains
 * a usable ticket. A plain (unsalted) SHA-256 is enough here: the ticket has 256 random bits,
 * so there is nothing to brute-force, unlike a password.
 */
export function hashTicket(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex");
}

interface StoredTicket {
  user: AuthenticatedUser;
  expiresAt: number;
}

export interface InMemoryRealtimeTicketStoreOptions {
  /** Clock (ms). Tests inject one to expire tickets without waiting. */
  now?: () => number;
  /** Upper bound on outstanding (unexpired) tickets. */
  maxTickets?: number;
}

export class InMemoryRealtimeTicketStore implements RealtimeTicketStore {
  private readonly tickets = new Map<string, StoredTicket>();
  private readonly now: () => number;
  private readonly maxTickets: number;

  constructor({ now = Date.now, maxTickets = DEFAULT_MAX_TICKETS }: InMemoryRealtimeTicketStoreOptions = {}) {
    this.now = now;
    this.maxTickets = maxTickets;
  }

  async issue(user: AuthenticatedUser, ttlMs: number): Promise<IssuedTicket> {
    const now = this.now();
    this.sweepExpired(now);
    if (this.tickets.size >= this.maxTickets) {
      throw AppError.tooManyRequests(Math.ceil(ttlMs / 1000));
    }

    const ticket = generateTicket();
    const expiresAt = now + ttlMs;
    this.tickets.set(hashTicket(ticket), { user: structuredClone(user), expiresAt });
    return { ticket, expiresAt: new Date(expiresAt) };
  }

  async consume(ticket: string): Promise<AuthenticatedUser | null> {
    if (!TICKET_PATTERN.test(ticket)) return null;
    const key = hashTicket(ticket);
    const stored = this.tickets.get(key);
    // Delete before checking expiry: get + delete with no await in between is atomic
    // here, so two upgrades racing with the same ticket can't both succeed.
    this.tickets.delete(key);
    if (stored === undefined || stored.expiresAt <= this.now()) return null;
    return stored.user;
  }

  async deleteExpired(limit: number): Promise<number> {
    const now = this.now();
    let deleted = 0;
    for (const [key, stored] of this.tickets) {
      if (deleted >= limit) break;
      if (stored.expiresAt <= now) {
        this.tickets.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  get size(): number {
    return this.tickets.size;
  }

  private sweepExpired(now: number): void {
    for (const [key, stored] of this.tickets) {
      if (stored.expiresAt <= now) this.tickets.delete(key);
    }
  }
}
