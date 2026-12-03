import type { Kysely, Selectable } from "kysely";

import { runQuery } from "../../infrastructure/database/database-errors.js";
import type { Database, RealtimeTicketsTable } from "../../infrastructure/database/database.types.js";
import { topLimit } from "../../infrastructure/database/query-helpers.js";
import { ROLES, type AuthenticatedUser, type Role } from "../../interfaces/auth.interface.js";
import { AppError } from "../../utils/app-error.js";
import {
  DEFAULT_MAX_TICKETS,
  generateTicket,
  hashTicket,
  TICKET_PATTERN,
  type IssuedTicket,
  type RealtimeTicketStore,
} from "./realtime-ticket.store.js";

const AUTH_METHODS = ["mock", "jwt"] as const satisfies readonly AuthenticatedUser["method"][];

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

function isAuthMethod(value: string): value is AuthenticatedUser["method"] {
  return (AUTH_METHODS as readonly string[]).includes(value);
}

function toUser(row: Pick<Selectable<RealtimeTicketsTable>, "UserId" | "Roles" | "AuthMethod">): AuthenticatedUser {
  const roles = row.Roles === "" ? [] : row.Roles.split(",");
  if (!roles.every(isRole)) throw new Error("dbo.RealtimeTickets contains an unknown role");
  if (!isAuthMethod(row.AuthMethod)) throw new Error("dbo.RealtimeTickets contains an unknown auth method");
  return { id: row.UserId, roles, method: row.AuthMethod };
}

export interface SqlServerRealtimeTicketStoreOptions {
  /** Clock (ms). The same clock writes and checks ExpiresAt, so tests can move time. */
  now?: () => number;
  /** Upper bound on outstanding (unexpired) tickets across ALL instances. */
  maxTickets?: number;
}

/**
 * One-time tickets in dbo.RealtimeTickets, shared by every instance: a ticket issued by
 * instance A can open a WebSocket on instance B, and still only once.
 *
 * Single use is ONE statement: `DELETE ... OUTPUT deleted.* WHERE TokenHash = @h AND
 * ExpiresAt > @now`. SQL Server deletes a row at most once, so of 20 concurrent consumers
 * exactly one gets the row back; the others delete nothing and get null.
 */
export class SqlServerRealtimeTicketStore implements RealtimeTicketStore {
  private readonly db: Kysely<Database>;
  private readonly now: () => number;
  private readonly maxTickets: number;

  constructor(db: Kysely<Database>, { now = Date.now, maxTickets = DEFAULT_MAX_TICKETS }: SqlServerRealtimeTicketStoreOptions = {}) {
    this.db = db;
    this.now = now;
    this.maxTickets = maxTickets;
  }

  async issue(user: AuthenticatedUser, ttlMs: number): Promise<IssuedTicket> {
    const now = this.now();
    // A soft cap (two concurrent issues may both pass the count): it exists to stop a flood
    // from filling the table, not to be exact. The ticket endpoint is rate-limited as well.
    const { outstanding } = await runQuery(() =>
      this.db
        .selectFrom("RealtimeTickets")
        .select((eb) => eb.fn.countAll<number>().as("outstanding"))
        .where("ExpiresAt", ">", new Date(now))
        .executeTakeFirstOrThrow(),
    );
    if (Number(outstanding) >= this.maxTickets) throw AppError.tooManyRequests(Math.ceil(ttlMs / 1000));

    const ticket = generateTicket();
    const expiresAt = new Date(now + ttlMs);
    await runQuery(() =>
      this.db
        .insertInto("RealtimeTickets")
        .values({
          TokenHash: hashTicket(ticket),
          UserId: user.id,
          Roles: user.roles.join(","),
          AuthMethod: user.method,
          ExpiresAt: expiresAt,
        })
        .execute(),
    );
    return { ticket, expiresAt };
  }

  async consume(ticket: string): Promise<AuthenticatedUser | null> {
    if (!TICKET_PATTERN.test(ticket)) return null; // never query with garbage
    const row = await runQuery(() =>
      this.db
        .deleteFrom("RealtimeTickets")
        .output(["deleted.UserId", "deleted.Roles", "deleted.AuthMethod"])
        .where("TokenHash", "=", hashTicket(ticket))
        .where("ExpiresAt", ">", new Date(this.now()))
        .executeTakeFirst(),
    );
    return row === undefined ? null : toUser(row);
  }

  async deleteExpired(limit: number): Promise<number> {
    const top = topLimit(limit); // validated before the query, so a bad limit is a RangeError, not a database error
    const result = await runQuery(() =>
      this.db
        .deleteFrom("RealtimeTickets")
        .top(top)
        .where("ExpiresAt", "<=", new Date(this.now()))
        .executeTakeFirst(),
    );
    return Number(result.numDeletedRows);
  }
}
