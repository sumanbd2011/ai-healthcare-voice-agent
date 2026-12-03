import { InMemoryChatMessageRepository, InMemoryChatRoomRepository } from "../../src/modules/chat/chat.repository.js";
import { describeChatRepositoryContract } from "../contracts/chat-repository.contract.js";

// The same contract runs against SQL Server in tests/integration/chat-repository.sqlserver.test.ts.
describeChatRepositoryContract("in-memory", {
  create: async () => ({ rooms: new InMemoryChatRoomRepository(), messages: new InMemoryChatMessageRepository() }),
});
