import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Room } from "@prisma/client";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import { RoomMembershipService } from "../../src/chat/room-membership.service";
import { PrismaService } from "../../src/prisma/prisma.service";
import type { SharingClient } from "../../src/sharing/sharing.client";
import { TopicAuthorizer } from "../../src/realtime/topic-authorizer";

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

const NOT_A_MEMBER = {
  member: false,
  owner: false,
  permWrite: false,
  permGrant: false,
};

describe("RoomMembershipService", () => {
  let service: RoomMembershipService;
  let prisma: DeepMockProxy<PrismaService>;
  let sharing: DeepMockProxy<SharingClient>;
  let authorizer: TopicAuthorizer;

  beforeEach(() => {
    prisma = mockDeep<PrismaService>();
    sharing = mockDeep<SharingClient>();
    authorizer = new TopicAuthorizer();
    service = new RoomMembershipService(
      prisma,
      sharing as unknown as SharingClient,
      authorizer,
    );
  });

  describe("60 s positive cache", () => {
    const MEMBER = {
      member: true,
      owner: false,
      permWrite: true,
      permGrant: false,
    };

    afterEach(() => jest.useRealTimers());

    it("asks nexus-sharing once for repeated checks of a member", async () => {
      sharing.check.mockResolvedValue(MEMBER);
      const room = makeRoom();

      await service.access(room, "user-1");
      const second = await service.access(room, "user-1");

      expect(second).toEqual({ member: true, write: true, admin: false });
      expect(sharing.check).toHaveBeenCalledTimes(1);
    });

    it("never caches a refusal", async () => {
      sharing.check.mockResolvedValue(NOT_A_MEMBER);
      const room = makeRoom();

      await service.access(room, "user-1");
      await service.access(room, "user-1");

      expect(sharing.check).toHaveBeenCalledTimes(2);
    });

    it("asks again once the minute is up", async () => {
      jest.useFakeTimers({ now: 1_000 });
      sharing.check.mockResolvedValue(MEMBER);
      const room = makeRoom();

      await service.access(room, "user-1");
      jest.setSystemTime(1_000 + 60_000);
      await service.access(room, "user-1");

      expect(sharing.check).toHaveBeenCalledTimes(2);
    });

    it("forgets a user's answers when the hub learns of a revocation", async () => {
      sharing.check.mockResolvedValueOnce(MEMBER);
      sharing.check.mockResolvedValueOnce(NOT_A_MEMBER);
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-1",
      });

      await service.access(room, "user-1");
      // What the share-revoked consumer does, via RealtimeService.reauthorizeUser.
      authorizer.invalidateUser("user-1");
      const after = await service.access(room, "user-1");

      expect(after.member).toBe(false);
      expect(sharing.check).toHaveBeenCalledTimes(2);
    });

    it("forgets a room's answers on a local roster change", async () => {
      sharing.check.mockResolvedValue(MEMBER);
      const room = makeRoom();

      await service.access(room, "user-1");
      authorizer.invalidate("room:room-1", "user-1");
      await service.access(room, "user-1");

      expect(sharing.check).toHaveBeenCalledTimes(2);
    });

    it("keeps one user's answer when another user loses access", async () => {
      sharing.check.mockResolvedValue(MEMBER);
      const room = makeRoom();

      await service.access(room, "user-1");
      authorizer.invalidateUser("user-2");
      await service.access(room, "user-1");

      expect(sharing.check).toHaveBeenCalledTimes(1);
    });
  });

  describe("DM rooms resolve locally", () => {
    it("admits a member of the pair without asking nexus-sharing", async () => {
      const room = makeRoom({ kind: "DM", dmKey: "abc" });
      prisma.roomMember.findUnique.mockResolvedValue({
        roomId: "room-1",
      } as never);

      const access = await service.access(room, "user-1");

      expect(access).toEqual({ member: true, write: true, admin: false });
      // A fixed pair has no invites and nothing to revoke, so the sharing round
      // trip would be machinery around an empty question.
      expect(sharing.check).not.toHaveBeenCalled();
    });

    it("refuses someone outside the pair", async () => {
      const room = makeRoom({ kind: "DM", dmKey: "abc" });
      prisma.roomMember.findUnique.mockResolvedValue(null);

      await expect(service.access(room, "outsider")).resolves.toEqual({
        member: false,
        write: false,
        admin: false,
      });
    });

    it("never grants admin in a DM", async () => {
      const room = makeRoom({ kind: "DM", dmKey: "abc" });
      prisma.roomMember.findUnique.mockResolvedValue({
        roomId: "room-1",
      } as never);

      const access = await service.access(room, "user-1");

      expect(access.admin).toBe(false);
    });
  });

  describe("GROUP rooms resolve through nexus-sharing", () => {
    it("asks about the room as its own resource", async () => {
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: true,
        permGrant: false,
      });

      await service.access(makeRoom(), "user-1");

      expect(sharing.check).toHaveBeenCalledWith("room", "room-1", "user-1");
    });

    it("maps permGrant to admin", async () => {
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: true,
        permGrant: true,
      });

      await expect(service.access(makeRoom(), "user-1")).resolves.toEqual({
        member: true,
        write: true,
        admin: true,
      });
    });

    it("gives the resource owner both", async () => {
      sharing.check.mockResolvedValue({
        member: true,
        owner: true,
        permWrite: false,
        permGrant: false,
      });

      await expect(service.access(makeRoom(), "owner-1")).resolves.toEqual({
        member: true,
        write: true,
        admin: true,
      });
    });

    it("admits the creator, who holds no share of their own", async () => {
      // Regression: nexus-sharing records grantees, so a freshly created room
      // with nobody invited yet reports its own creator as a non-member — and
      // the room 404s for the person who just made it.
      sharing.check.mockResolvedValue(NOT_A_MEMBER);

      await expect(
        service.access(makeRoom({ createdBy: "owner-1" }), "owner-1"),
      ).resolves.toEqual({ member: true, write: true, admin: true });
    });

    it("does not ask nexus-sharing about the creator at all", async () => {
      sharing.check.mockResolvedValue(NOT_A_MEMBER);

      await service.access(makeRoom({ createdBy: "owner-1" }), "owner-1");

      expect(sharing.check).not.toHaveBeenCalled();
    });

    it("admits a read-only member without write", async () => {
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: false,
        permGrant: false,
      });

      await expect(service.access(makeRoom(), "reader")).resolves.toEqual({
        member: true,
        write: false,
        admin: false,
      });
    });
  });

  describe("LINKED rooms defer to their source resource", () => {
    it("asks about the trip, not the room", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: true,
        permGrant: false,
      });

      await service.access(room, "user-1");

      // This is what makes removal from the trip removal from its chat, with no
      // sync step in between.
      expect(sharing.check).toHaveBeenCalledWith("trip", "trip-9", "user-1");
    });

    it("does not honour createdBy on a linked room", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
        createdBy: "owner-1",
      });
      sharing.check.mockResolvedValue(NOT_A_MEMBER);

      // Its roster is the trip's. A membership minted from createdBy here is
      // one that removing them from the trip could never take away.
      await expect(service.access(room, "owner-1")).resolves.toEqual({
        member: false,
        write: false,
        admin: false,
      });
    });

    it("lets a read-only member of the trip speak in its chat", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      // No permWrite: on a trip that means "may not propose or vote", which is
      // a different question from whether they may talk about it.
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: false,
        permGrant: false,
      });

      await expect(service.access(room, "user-1")).resolves.toEqual({
        member: true,
        write: true,
        admin: false,
      });
    });

    it("makes whoever may invite to the trip an admin of its chat", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: false,
        permGrant: true,
      });

      await expect(service.access(room, "user-1")).resolves.toEqual({
        member: true,
        write: true,
        admin: true,
      });
    });

    it("admits the trip's owner, who nexus-sharing now knows about", async () => {
      // Before the resource owner registry, an owner held no share and so came
      // back as not-a-member — the creator of a trip nobody had been invited to
      // could not open its own chat.
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      sharing.check.mockResolvedValue({
        member: true,
        owner: true,
        permWrite: true,
        permGrant: true,
      });

      await expect(service.access(room, "owner-1")).resolves.toEqual({
        member: true,
        write: true,
        admin: true,
      });
    });

    it("treats a linked room with no source as unreachable", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: null,
        sourceId: null,
      });

      // Falling back to the room's own id would silently turn it into a private
      // group nobody could ever be added to.
      await expect(service.access(room, "user-1")).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("requireAccess", () => {
    it("404s a room the user is not in, rather than 403", async () => {
      prisma.room.findUnique.mockResolvedValue(makeRoom());
      sharing.check.mockResolvedValue(NOT_A_MEMBER);

      // 403 would confirm the room exists, which is itself a disclosure.
      await expect(service.requireAccess("room-1", "outsider")).rejects.toThrow(
        NotFoundException,
      );
    });

    it("404s a room that does not exist", async () => {
      prisma.room.findUnique.mockResolvedValue(null);

      await expect(service.requireAccess("nope", "user-1")).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("requireWrite", () => {
    it("refuses a read-only member", async () => {
      prisma.room.findUnique.mockResolvedValue(makeRoom());
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: false,
        permGrant: false,
      });

      await expect(service.requireWrite("room-1", "reader")).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe("requireAdmin", () => {
    it("refuses a member without permGrant", async () => {
      prisma.room.findUnique.mockResolvedValue(makeRoom());
      sharing.check.mockResolvedValue({
        member: true,
        owner: false,
        permWrite: true,
        permGrant: false,
      });

      await expect(service.requireAdmin("room-1", "member")).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe("memberIds", () => {
    it("adds the creator back to a shared room's roster", async () => {
      sharing.members.mockResolvedValue([
        {
          id: "s1",
          granteeUserId: "user-2",
          granteeUsername: "bo",
          permWrite: true,
          permGrant: false,
        },
      ]);

      const ids = await service.memberIds(makeRoom({ createdBy: "owner-1" }));

      // nexus-sharing lists grantees, and an owner holds no share of their own —
      // so without this they would be left out of their own room's fan-out.
      expect(ids.sort()).toEqual(["owner-1", "user-2"]);
    });

    it("reads a DM's pair locally", async () => {
      prisma.roomMember.findMany.mockResolvedValue([
        { userId: "user-1" },
        { userId: "user-2" },
      ] as never);

      const ids = await service.memberIds(
        makeRoom({ kind: "DM", dmKey: "abc" }),
      );

      expect(ids.sort()).toEqual(["user-1", "user-2"]);
      expect(sharing.members).not.toHaveBeenCalled();
    });
  });
});
