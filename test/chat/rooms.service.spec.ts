import { BadRequestException } from "@nestjs/common";
import type { Room } from "@prisma/client";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import { RoomsService, dmKeyFor } from "../../src/chat/rooms.service";
import { PrismaService } from "../../src/prisma/prisma.service";
import type { RoomMembershipService } from "../../src/chat/room-membership.service";
import type { SharingClient } from "../../src/sharing/sharing.client";
import type { UserClient } from "../../src/user/user.client";
import type { RealtimeService } from "../../src/realtime/realtime.service";
import type { TopicAuthorizer } from "../../src/realtime/topic-authorizer";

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

describe("RoomsService", () => {
  let service: RoomsService;
  let prisma: DeepMockProxy<PrismaService>;
  let membership: DeepMockProxy<RoomMembershipService>;
  let sharing: DeepMockProxy<SharingClient>;
  let users: DeepMockProxy<UserClient>;
  let realtime: DeepMockProxy<RealtimeService>;
  let authorizer: DeepMockProxy<TopicAuthorizer>;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    membership = mockDeep<RoomMembershipService>();
    sharing = mockDeep<SharingClient>();
    users = mockDeep<UserClient>();
    realtime = mockDeep<RealtimeService>();
    authorizer = mockDeep<TopicAuthorizer>();
    service = new RoomsService(
      prisma,
      membership as unknown as RoomMembershipService,
      sharing as unknown as SharingClient,
      users as unknown as UserClient,
      realtime as unknown as RealtimeService,
      authorizer as unknown as TopicAuthorizer,
    );
  });

  describe("dmKeyFor", () => {
    it("is the same key whichever of the pair asks first", () => {
      expect(dmKeyFor("a", "b")).toBe(dmKeyFor("b", "a"));
    });

    it("differs per pair", () => {
      expect(dmKeyFor("a", "b")).not.toBe(dmKeyFor("a", "c"));
    });
  });

  describe("openDm", () => {
    it("returns the existing room rather than opening a second one", async () => {
      const existing = makeRoom({
        kind: "DM",
        dmKey: dmKeyFor("user-1", "user-2"),
      });
      prisma.room.findUnique.mockResolvedValue(existing);

      await expect(service.openDm("user-1", "user-2")).resolves.toBe(existing);
      expect(prisma.room.create).not.toHaveBeenCalled();
    });

    it("creates both membership rows at once", async () => {
      prisma.room.findUnique.mockResolvedValue(null);
      prisma.room.create.mockResolvedValue(makeRoom({ kind: "DM" }));

      await service.openDm("user-1", "user-2");

      expect(prisma.room.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            kind: "DM",
            members: { create: [{ userId: "user-1" }, { userId: "user-2" }] },
          }),
        }),
      );
    });

    it("refuses a DM with yourself", async () => {
      await expect(service.openDm("user-1", "user-1")).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe("openLinked", () => {
    it("is idempotent on the source resource", async () => {
      const existing = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      prisma.room.findUnique.mockResolvedValue(existing);

      // The owning service can call this freely — on creation, on retry, on a
      // redeploy — without ending up with two rooms for one trip.
      await expect(
        service.openLinked("trip", "trip-9", "Iceland", "owner-1"),
      ).resolves.toBe(existing);
      expect(prisma.room.create).not.toHaveBeenCalled();
    });

    it("records the source so membership can be resolved later", async () => {
      prisma.room.findUnique.mockResolvedValue(null);
      prisma.room.create.mockResolvedValue(makeRoom({ kind: "LINKED" }));

      await service.openLinked("trip", "trip-9", "Iceland", "owner-1");

      expect(prisma.room.create).toHaveBeenCalledWith({
        data: {
          kind: "LINKED",
          title: "Iceland",
          createdBy: "owner-1",
          sourceType: "trip",
          sourceId: "trip-9",
        },
      });
    });
  });

  describe("removeMember", () => {
    beforeEach(() => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom(),
        access: { member: true, write: true, admin: true },
      });
    });

    it("refuses on a linked room", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({
          kind: "LINKED",
          sourceType: "trip",
          sourceId: "trip-9",
        }),
        access: { member: true, write: true, admin: true },
      });

      // Its roster is the trip's. Removing someone here while they remain on the
      // trip is a state this design cannot represent.
      await expect(
        service.removeMember("room-1", "owner-1", "user-2"),
      ).rejects.toThrow(BadRequestException);
    });

    it("refuses on a DM", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ kind: "DM", dmKey: "abc" }),
        access: { member: true, write: true, admin: false },
      });

      await expect(
        service.removeMember("room-1", "user-1", "user-2"),
      ).rejects.toThrow(BadRequestException);
    });

    it("lets a member remove themselves without admin", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom(),
        access: { member: true, write: true, admin: false },
      });

      await service.removeMember("room-1", "user-2", "user-2");

      expect(prisma.roomMember.deleteMany).toHaveBeenCalled();
    });

    it("drops the cached authorization for the person removed", async () => {
      await service.removeMember("room-1", "owner-1", "user-2");

      // Otherwise they keep receiving events for up to the cache window.
      expect(authorizer.invalidate).toHaveBeenCalledWith(
        "room:room-1",
        "user-2",
      );
    });
  });

  describe("members", () => {
    it("adds the creator, who holds no share of their own", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ createdBy: "owner-1" }),
        access: { member: true, write: true, admin: true },
      });
      sharing.members.mockResolvedValue([
        {
          id: "s1",
          granteeUserId: "user-2",
          granteeUsername: "bo",
          permWrite: true,
          permGrant: false,
        },
      ]);
      users.findUsername.mockResolvedValue("ann");

      const members = await service.members("room-1", "owner-1");

      expect(members).toEqual([
        { userId: "owner-1", username: "ann", write: true, admin: true },
        { userId: "user-2", username: "bo", write: true, admin: false },
      ]);
    });

    it("does not double-list a creator who also holds a share", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ createdBy: "owner-1" }),
        access: { member: true, write: true, admin: true },
      });
      sharing.members.mockResolvedValue([
        {
          id: "s1",
          granteeUserId: "owner-1",
          granteeUsername: "ann",
          permWrite: true,
          permGrant: true,
        },
      ]);

      const members = await service.members("room-1", "owner-1");

      expect(members).toHaveLength(1);
      expect(users.findUsername).not.toHaveBeenCalled();
    });

    it("resolves a DM's pair through nexus-user", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ kind: "DM", dmKey: "abc" }),
        access: { member: true, write: true, admin: false },
      });
      prisma.roomMember.findMany.mockResolvedValue([
        { userId: "user-1" },
        { userId: "user-2" },
      ] as never);
      users.findUsernames.mockResolvedValue(
        new Map([
          ["user-1", "ann"],
          ["user-2", "bo"],
        ]),
      );

      const members = await service.members("room-1", "user-1");

      // A DM's pair is stored as ids, so there is no grantee username to read.
      expect(members.map((m) => m.username)).toEqual(["ann", "bo"]);
      expect(sharing.members).not.toHaveBeenCalled();
    });
  });

  describe("list", () => {
    it("spans DMs, group rooms, linked rooms and rooms you created", async () => {
      prisma.roomMember.findMany.mockResolvedValue([
        { roomId: "dm-1" },
      ] as never);
      sharing.grantedTo.mockResolvedValue([
        {
          resourceType: "room",
          resourceId: "group-1",
          permWrite: true,
          permGrant: false,
        },
        {
          resourceType: "trip",
          resourceId: "trip-9",
          permWrite: true,
          permGrant: false,
        },
      ]);
      prisma.room.findMany.mockResolvedValue([]);

      await service.list("user-1");

      const where = prisma.room.findMany.mock.calls[0]![0]!.where as {
        OR: unknown[];
      };
      expect(where.OR).toEqual([
        { id: { in: ["dm-1", "group-1"] } },
        { createdBy: "user-1" },
        { sourceType: "trip", sourceId: "trip-9" },
      ]);
    });
  });
});
