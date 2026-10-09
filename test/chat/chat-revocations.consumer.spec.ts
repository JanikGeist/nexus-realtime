import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import type {
  ConsumerDefinition,
  MessageConsumers,
  ReceivedMessage,
} from "@janikgeist/nexus-messaging";
import type { PrismaService } from "../../src/prisma/prisma.service";
import { ChatRevocationsConsumer } from "../../src/chat/chat-revocations.consumer";
import type { ShareRevoked } from "../../src/realtime/share-revocations.consumer";

const REVOKED: ShareRevoked = {
  shareId: "share-1",
  resourceType: "room",
  resourceId: "room-1",
  ownerUserId: "owner-1",
  userId: "user-1",
};

describe("ChatRevocationsConsumer", () => {
  let prisma: DeepMockProxy<PrismaService>;
  let definition: ConsumerDefinition<ShareRevoked>;

  beforeEach(async () => {
    prisma = mockDeep<PrismaService>();
    prisma.roomMember.deleteMany.mockResolvedValue({ count: 1 });
    const consumers = {
      register: jest.fn(async (d: ConsumerDefinition<ShareRevoked>) => {
        definition = d;
      }),
    } as unknown as MessageConsumers;
    await new ChatRevocationsConsumer(
      consumers,
      prisma as unknown as PrismaService,
    ).onModuleInit();
  });

  it("consumes sharing.share.revoked on its own queue", () => {
    expect(definition.purpose).toBe("chat-revocations");
    expect(definition.bindings).toEqual([
      { exchange: "nexus.events", routingKey: "sharing.share.revoked" },
    ]);
  });

  it("drops the member's row of a group room whose share was revoked", async () => {
    await definition.handle({ data: REVOKED } as ReceivedMessage<ShareRevoked>);

    expect(prisma.roomMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", room: { id: "room-1", kind: "GROUP" } },
    });
  });

  it("drops the member's row of the room linked to a revoked trip", async () => {
    await definition.handle({
      data: { ...REVOKED, resourceType: "trip", resourceId: "trip-1" },
    } as ReceivedMessage<ShareRevoked>);

    expect(prisma.roomMember.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        room: { kind: "LINKED", sourceType: "trip", sourceId: "trip-1" },
      },
    });
  });
});
