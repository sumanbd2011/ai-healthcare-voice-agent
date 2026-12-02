import type { RawData } from "ws";
import { z } from "zod";

import { ERROR_CODES } from "../../constants/error-codes.js";
import { HTTP_STATUS } from "../../constants/http-status.js";
import { toValidationIssues } from "../../middleware/validate-request.middleware.js";
import { AppError } from "../../utils/app-error.js";
import type { ConnectionManager } from "./connection-manager.js";
import type { RealtimeConnection } from "./realtime-connection.js";
import { envelopeSchema } from "./realtime.schemas.js";

export interface MessageContext {
  connection: RealtimeConnection;
  manager: ConnectionManager;
}

/** A message schema the router can dispatch on: a strict object with a literal `type`. */
type RoutableSchema = z.ZodObject<{ type: z.ZodLiteral<string>; id: z.ZodOptional<z.ZodString>; payload: z.ZodType }>;

export type MessageHandler<S extends RoutableSchema> = (
  message: z.output<S>,
  context: MessageContext,
) => void | Promise<void>;

interface Route {
  schema: RoutableSchema;
  handler: (message: unknown, context: MessageContext) => void | Promise<void>;
}

/** Outcome of turning raw frame data into a validated message bound to its handler. */
export type ResolvedMessage =
  | { ok: true; type: string; run: (context: MessageContext) => void | Promise<void> }
  | { ok: false; error: AppError; id?: string };

function toText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * Maps `type` → (schema, handler). Adding a message type means registering one more
 * handler; the connection, server and error handling code do not change.
 */
export class MessageRouter {
  private readonly routes = new Map<string, Route>();

  on<S extends RoutableSchema>(schema: S, handler: MessageHandler<S>): this {
    const type = schema.shape.type.value;
    if (this.routes.has(type)) throw new Error(`Duplicate handler for message type "${type}"`);
    this.routes.set(type, { schema, handler: handler as Route["handler"] });
    return this;
  }

  get types(): string[] {
    return [...this.routes.keys()];
  }

  /** Parses and validates one incoming frame. Never throws: failures are returned as AppErrors. */
  resolve(data: RawData, isBinary: boolean): ResolvedMessage {
    if (isBinary) {
      return {
        ok: false,
        error: new AppError({
          message: "Binary frames are not supported; send JSON text frames",
          statusCode: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE,
          code: ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
        }),
      };
    }

    let json: unknown;
    try {
      json = JSON.parse(toText(data));
    } catch {
      return {
        ok: false,
        error: new AppError({ message: "Message is not valid JSON", statusCode: HTTP_STATUS.BAD_REQUEST, code: ERROR_CODES.INVALID_JSON }),
      };
    }

    const envelope = envelopeSchema.safeParse(json);
    if (!envelope.success) {
      return {
        ok: false,
        error: AppError.validation("Message must be an object with a string \"type\"", {
          issues: toValidationIssues("body", envelope.error),
        }),
      };
    }
    const id = typeof envelope.data.id === "string" ? envelope.data.id : undefined;

    const route = this.routes.get(envelope.data.type);
    if (route === undefined) {
      return {
        ok: false,
        id,
        error: AppError.badRequest(`Unknown message type "${envelope.data.type}"`, { supportedTypes: this.types }),
      };
    }

    const parsed = route.schema.safeParse(json);
    if (!parsed.success) {
      return {
        ok: false,
        id,
        error: AppError.validation("Message validation failed", { issues: toValidationIssues("body", parsed.error) }),
      };
    }

    return { ok: true, type: envelope.data.type, run: (context) => route.handler(parsed.data, context) };
  }
}
