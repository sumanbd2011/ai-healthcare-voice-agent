import { InMemoryRealtimeTicketStore } from "../../src/modules/realtime/realtime-ticket.store.js";
import { InMemoryIdempotencyStore } from "../../src/services/idempotency.service.js";
import { describeIdempotencyStoreContract, describeRealtimeTicketStoreContract } from "../contracts/expiring-stores.contract.js";

// The same contracts run against SQL Server in tests/integration/expiring-stores.sqlserver.test.ts.
describeRealtimeTicketStoreContract("in-memory", {
  create: async (options) => new InMemoryRealtimeTicketStore(options),
});

describeIdempotencyStoreContract("in-memory", {
  create: async (options) => new InMemoryIdempotencyStore(options),
});
