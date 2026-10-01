import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type {
  ConsumerDefinition,
  MessageConsumers,
  ReceivedMessage,
} from "@janikgeist/nexus-messaging";
import { PoisonMessageError } from "@janikgeist/nexus-messaging";
import type { PrismaService } from "../../src/prisma/prisma.service";
import {
  DELETED_USER_ID,
  UserCleanupConsumer,
  toUserDeleted,
  type UserDeleted,
} from "../../src/chat/user-cleanup.consumer";

describe("UserCleanupConsumer", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let definition: ConsumerDefinition<UserDeleted>;

  beforeEach(async () => {
    prisma = mockDeep<PrismaService>();
    prisma.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
      fn(prisma)) as never);
    prisma.room.deleteMany.mockResolvedValue({ count: 1 });
    prisma.message.updateMany.mockResolvedValue({ count: 5 });
    prisma.roomMember.deleteMany.mockResolvedValue({ count: 2 });
    const consumers = {
      register: jest.fn(async (d: ConsumerDefinition<UserDeleted>) => {
        definition = d;
      }),
    } as unknown as MessageConsumers;
    await new UserCleanupConsumer(
      consumers,
      prisma as unknown as PrismaService,
    ).onModuleInit();
    await definition.handle({
      data: { userId: "sub-1" },
    } as ReceivedMessage<UserDeleted>);
  });

  it("consumes user.user.deleted on realtime.user-cleanup", () => {
    expect(definition.purpose).toBe("user-cleanup");
    expect(definition.bindings).toEqual([
      { exchange: "nexus.events", routingKey: "user.user.deleted" },
    ]);
  });

  it("deletes the group and linked rooms they created, but not DMs", () => {
    expect(prisma.room.deleteMany).toHaveBeenCalledWith({
      where: { createdBy: "sub-1", kind: { in: ["GROUP", "LINKED"] } },
    });
  });

  it("anonymises their messages everywhere else", () => {
    expect(prisma.message.updateMany).toHaveBeenCalledWith({
      where: { senderId: "sub-1" },
      data: { senderId: DELETED_USER_ID },
    });
  });

  it("removes their memberships and anonymises the DMs they opened", () => {
    expect(prisma.roomMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: "sub-1" },
    });
    expect(prisma.room.updateMany).toHaveBeenCalledWith({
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
