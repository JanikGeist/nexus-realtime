import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Message, Room } from "@prisma/client";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import {
  MessagesService,
  toMessageView,
} from "../../src/chat/messages.service";
import { PrismaService } from "../../src/prisma/prisma.service";
import type { RoomMembershipService } from "../../src/chat/room-membership.service";
import type { RoomsService } from "../../src/chat/rooms.service";
import type { RealtimeService } from "../../src/realtime/realtime.service";
import type { NotificationsClient } from "../../src/notifications/notifications.client";

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: "room-1",
    kind: "GROUP",
    title: "General",
    createdBy: "owner-1",
    sourceType: null,
    sourceId: null,
    dmKey: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    roomId: "room-1",
    seq: 5n,
    senderId: "user-1",
    body: "hello",
    replyToId: null,
    editedAt: null,
    deletedAt: null,
    createdAt: new Date("2026-08-24T10:00:00.000Z"),
    ...overrides,
  };
}

describe("MessagesService", () => {
  let service: MessagesService;
  let prisma: DeepMockProxy<PrismaService>;
  let membership: DeepMockProxy<RoomMembershipService>;
  let rooms: DeepMockProxy<RoomsService>;
  let realtime: DeepMockProxy<RealtimeService>;
  let notifications: DeepMockProxy<NotificationsClient>;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    membership = mockDeep<RoomMembershipService>();
    rooms = mockDeep<RoomsService>();
    realtime = mockDeep<RealtimeService>();
    notifications = mockDeep<NotificationsClient>();
    service = new MessagesService(
      prisma,
      membership as unknown as RoomMembershipService,
      rooms as unknown as RoomsService,
      realtime as unknown as RealtimeService,
      notifications as unknown as NotificationsClient,
    );
    membership.requireWrite.mockResolvedValue(makeRoom());
    membership.requireAccess.mockResolvedValue({
      room: makeRoom(),
      access: { member: true, write: true, admin: false },
    });
    membership.memberIds.mockResolvedValue([]);
    prisma.roomMember.findMany.mockResolvedValue([]);
  });

  describe("toMessageView", () => {
    it("renders seq as a string", () => {
      // JSON has no BigInt, so a raw seq would throw on serialisation.
      expect(toMessageView(makeMessage()).seq).toBe("5");
    });

    it("withholds the body of a deleted message", () => {
      const view = toMessageView(
        makeMessage({ deletedAt: new Date(), body: "" }),
      );

      expect(view.body).toBeNull();
      // The tombstone keeps its place so replies to it still resolve.
      expect(view.id).toBe("msg-1");
    });
  });

  describe("create", () => {
    it("publishes to the room's topic", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());

      await service.create("room-1", "user-1", { body: "hello" });

      expect(realtime.publish).toHaveBeenCalledWith(
        "room:room-1",
        expect.objectContaining({
          type: "message.created",
          actorUserId: "user-1",
        }),
      );
    });

    it("carries ids rather than the message body", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());

      await service.create("room-1", "user-1", { body: "secret" });

      const [, event] = realtime.publish.mock.calls[0]!;
      expect(JSON.stringify(event)).not.toContain("secret");
    });

    it("refuses a reply to a message in another room", async () => {
      prisma.message.findFirst.mockResolvedValue(null);

      // Scoped to the room, so a reply cannot confirm a message exists somewhere
      // the sender cannot see.
      await expect(
        service.create("room-1", "user-1", {
          body: "x",
          replyToId: "elsewhere",
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it("bumps the room so the list can order by recency", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());

      await service.create("room-1", "user-1", { body: "hello" });

      expect(prisma.room.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "room-1" } }),
      );
    });
  });

  describe("update", () => {
    it("refuses editing someone else's message", async () => {
      prisma.message.findFirst.mockResolvedValue(
        makeMessage({ senderId: "someone-else" }),
      );

      await expect(
        service.update("room-1", "msg-1", "user-1", "edit"),
      ).rejects.toThrow(ForbiddenException);
    });

    it("refuses editing a deleted message", async () => {
      prisma.message.findFirst.mockResolvedValue(
        makeMessage({ deletedAt: new Date() }),
      );

      await expect(
        service.update("room-1", "msg-1", "user-1", "edit"),
      ).rejects.toThrow(ForbiddenException);
    });

    it("stamps editedAt", async () => {
      prisma.message.findFirst.mockResolvedValue(makeMessage());
      prisma.message.update.mockResolvedValue(
        makeMessage({ editedAt: new Date() }),
      );

      await service.update("room-1", "msg-1", "user-1", "edited");

      expect(prisma.message.update).toHaveBeenCalledWith({
        where: { id: "msg-1" },
        data: { body: "edited", editedAt: expect.any(Date) },
      });
    });
  });

  describe("remove", () => {
    it("clears the text but keeps the row", async () => {
      prisma.message.findFirst.mockResolvedValue(makeMessage());
      prisma.message.update.mockResolvedValue(
        makeMessage({ deletedAt: new Date() }),
      );

      await service.remove("room-1", "msg-1", "user-1");

      // A deletion that leaves the words in the database is not one.
      expect(prisma.message.update).toHaveBeenCalledWith({
        where: { id: "msg-1" },
        data: { deletedAt: expect.any(Date), body: "" },
      });
    });

    it("is idempotent", async () => {
      prisma.message.findFirst.mockResolvedValue(
        makeMessage({ deletedAt: new Date() }),
      );

      await service.remove("room-1", "msg-1", "user-1");

      expect(prisma.message.update).not.toHaveBeenCalled();
    });
  });

  describe("markRead", () => {
    it("advances the cursor and tells the room", async () => {
      prisma.message.findFirst.mockResolvedValue(makeMessage({ seq: 10n }));
      prisma.roomMember.findUnique.mockResolvedValue(null);

      await service.markRead("room-1", "user-2", "msg-1");

      expect(prisma.roomMember.upsert).toHaveBeenCalled();
      expect(realtime.publish).toHaveBeenCalledWith(
        "room:room-1",
        expect.objectContaining({ type: "message.read", messageId: "msg-1" }),
      );
    });

    it("carries the ids directly rather than making subscribers re-fetch", async () => {
      prisma.message.findFirst.mockResolvedValue(makeMessage({ seq: 10n }));
      prisma.roomMember.findUnique.mockResolvedValue(null);

      await service.markRead("room-1", "user-2", "msg-1");

      const [, event] = realtime.publish.mock.calls[0]!;
      // A fetch per receipt would cost more than the receipt.
      expect(event).toMatchObject({ messageId: "msg-1", seq: "10" });
    });

    it("never walks the cursor backwards", async () => {
      prisma.message.findFirst.mockResolvedValue(
        makeMessage({ id: "old", seq: 3n }),
      );
      prisma.roomMember.findUnique.mockResolvedValue({
        lastReadMessageId: "newer",
      } as never);
      prisma.message.findUnique.mockResolvedValue({ seq: 10n } as never);

      await service.markRead("room-1", "user-2", "old");

      // An older tab catching up must not undo a receipt everyone has seen.
      expect(prisma.roomMember.upsert).not.toHaveBeenCalled();
      expect(realtime.publish).not.toHaveBeenCalled();
    });

    it("404s a message from another room", async () => {
      prisma.message.findFirst.mockResolvedValue(null);

      await expect(
        service.markRead("room-1", "user-2", "elsewhere"),
      ).rejects.toThrow(NotFoundException);
    });

    it("reads only the message's position, never its body", async () => {
      prisma.message.findFirst.mockResolvedValue({ seq: 10n } as never);
      prisma.roomMember.findUnique.mockResolvedValue(null);

      await service.markRead("room-1", "user-2", "msg-1");

      expect(prisma.message.findFirst).toHaveBeenCalledWith({
        where: { id: "msg-1", roomId: "room-1" },
        select: { seq: true },
      });
    });
  });

  describe("unreadCounts", () => {
    it("counts every room in one grouped query, each from its own cursor", async () => {
      prisma.roomMember.findMany.mockResolvedValue([
        { roomId: "room-1", lastReadMessageId: "read-1" },
        { roomId: "room-2", lastReadMessageId: null },
      ] as never);
      prisma.message.findMany.mockResolvedValue([
        { id: "read-1", seq: 7n },
      ] as never);
      (prisma.message.groupBy as unknown as jest.Mock).mockResolvedValue([
        { roomId: "room-1", _count: { _all: 2 } },
      ]);

      const counts = await service.unreadCounts(
        ["room-1", "room-2", "room-3"],
        "user-2",
      );

      expect(counts).toEqual({ "room-1": 2, "room-2": 0, "room-3": 0 });
      expect(prisma.message.count).not.toHaveBeenCalled();
      expect(prisma.message.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.message.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ["roomId"],
          where: {
            deletedAt: null,
            senderId: { not: "user-2" },
            OR: [
              { roomId: "room-1", seq: { gt: 7n } },
              { roomId: "room-2", seq: { gt: 0n } },
              { roomId: "room-3", seq: { gt: 0n } },
            ],
          },
        }),
      );
    });

    it("asks nothing for no rooms", async () => {
      await expect(service.unreadCounts([], "user-2")).resolves.toEqual({});
      expect(prisma.message.groupBy).not.toHaveBeenCalled();
    });
  });

  describe("notification fan-out", () => {
    it("skips people who are watching the room", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());
      membership.memberIds.mockResolvedValue(["user-1", "watching", "absent"]);
      realtime.isPresent.mockImplementation(
        (_topic, userId) => userId === "watching",
      );

      await service.create("room-1", "user-1", { body: "hello" });
      await new Promise((r) => setImmediate(r));

      const recipients = notifications.send.mock.calls.map(
        (c) => c[0].recipientUserId,
      );
      // Someone with the room open has already seen it.
      expect(recipients).toEqual(["absent"]);
    });

    it("skips muted members", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());
      membership.memberIds.mockResolvedValue(["user-1", "muted"]);
      prisma.roomMember.findMany.mockResolvedValue([
        { userId: "muted" },
      ] as never);
      realtime.isPresent.mockReturnValue(false);

      await service.create("room-1", "user-1", { body: "hello" });
      await new Promise((r) => setImmediate(r));

      expect(notifications.send).not.toHaveBeenCalled();
    });

    it("collapses a busy room under one context key", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());
      membership.memberIds.mockResolvedValue(["absent"]);
      realtime.isPresent.mockReturnValue(false);

      await service.create("room-1", "user-1", { body: "hello" });
      await new Promise((r) => setImmediate(r));

      expect(notifications.send).toHaveBeenCalledWith(
        expect.objectContaining({ contextKey: "chat:room-1" }),
      );
    });

    it("does not fail the message when the push fails", async () => {
      prisma.message.create.mockResolvedValue(makeMessage());
      membership.memberIds.mockResolvedValue(["absent"]);
      realtime.isPresent.mockReturnValue(false);
      notifications.send.mockRejectedValue(new Error("notifications are down"));

      // A message that was written must not fail because its push did.
      await expect(
        service.create("room-1", "user-1", { body: "hi" }),
      ).resolves.toBeDefined();
      await new Promise((r) => setImmediate(r));
    });
  });
});
