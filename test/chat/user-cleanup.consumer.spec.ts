import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type {
  ConsumerDefinition,
  MessageConsumers,
  ReceivedMessage,
} from "@nexusofconstructs/messaging";
import { PoisonMessageError } from "@nexusofconstructs/messaging";
import type { Prisma } from "@prisma/client";
import {
  DELETED_USER_ID,
  UserCleanupConsumer,
  toUserDeleted,
  type UserDeleted,
} from "../../src/chat/user-cleanup.consumer";

describe("UserCleanupConsumer", () => {
  let tx: DeepMockProxy<Prisma.TransactionClient>;
  let definition: ConsumerDefinition<UserDeleted, Prisma.TransactionClient>;

  beforeEach(async () => {
    tx = mockDeep<Prisma.TransactionClient>();
    tx.room.deleteMany.mockResolvedValue({ count: 1 });
    tx.message.updateMany.mockResolvedValue({ count: 5 });
    tx.roomMember.deleteMany.mockResolvedValue({ count: 2 });
    const consumers = {
      register: jest.fn(
        async (
          d: ConsumerDefinition<UserDeleted, Prisma.TransactionClient>,
        ) => {
          definition = d;
        },
      ),
    } as unknown as MessageConsumers;
    await new UserCleanupConsumer(consumers).onModuleInit();
    await definition.handle({
      data: { userId: "sub-1" },
      tx: tx as Prisma.TransactionClient,
    } as ReceivedMessage<UserDeleted, Prisma.TransactionClient>);
  });

  it("consumes user.user.deleted on realtime.user-cleanup", () => {
    expect(definition.purpose).toBe("user-cleanup");
    expect(definition.bindings).toEqual([
      { exchange: "nexus.events", routingKey: "user.user.deleted" },
    ]);
  });

  it("deletes the group and linked rooms they created, but not DMs", () => {
    expect(tx.room.deleteMany).toHaveBeenCalledWith({
      where: { createdBy: "sub-1", kind: { in: ["GROUP", "LINKED"] } },
    });
  });

  it("anonymises their messages everywhere else", () => {
    expect(tx.message.updateMany).toHaveBeenCalledWith({
      where: { senderId: "sub-1" },
      data: { senderId: DELETED_USER_ID },
    });
  });

  it("removes their memberships and anonymises the DMs they opened", () => {
    expect(tx.roomMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: "sub-1" },
    });
    expect(tx.room.updateMany).toHaveBeenCalledWith({
      where: { createdBy: "sub-1" },
      data: { createdBy: DELETED_USER_ID },
    });
  });

  it("parks an event without a userId, or for the stand-in itself", () => {
    expect(() => toUserDeleted({})).toThrow(PoisonMessageError);
    expect(() => toUserDeleted({ userId: DELETED_USER_ID })).toThrow(
      PoisonMessageError,
    );
  });
});
