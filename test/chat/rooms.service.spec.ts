import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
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

  describe("createGroup", () => {
    beforeEach(() => {
      prisma.room.create.mockResolvedValue(
        makeRoom({ id: "room-1", kind: "GROUP", createdBy: "user-1" }),
      );
    });

    it("registers the creator as owner of record in nexus-sharing", async () => {
      sharing.setResourceOwner.mockResolvedValue();

      await service.createGroup("user-1", { title: "Crew" });

      expect(sharing.setResourceOwner).toHaveBeenCalledWith(
        "room",
        "room-1",
        "user-1",
      );
    });

    it("still opens the room when nexus-sharing is down", async () => {
      sharing.setResourceOwner.mockRejectedValue(new Error("sharing is down"));

      await expect(
        service.createGroup("user-1", { title: "Crew" }),
      ).resolves.toMatchObject({ id: "room-1" });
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
    function linkedRoom(overrides: Partial<Room> = {}): Room {
      return makeRoom({
        kind: "LINKED",
        title: "Iceland",
        sourceType: "trip",
        sourceId: "trip-9",
        ...overrides,
      });
    }

    it("is idempotent on the source resource", async () => {
      const existing = linkedRoom();
      prisma.room.findUnique.mockResolvedValue(existing);

      // The owning service can call this freely — on creation, on retry, on a
      // redeploy — without ending up with two rooms for one trip.
      await expect(
        service.openLinked("trip", "trip-9", "Iceland", "owner-1"),
      ).resolves.toBe(existing);
      expect(prisma.room.create).not.toHaveBeenCalled();
      expect(prisma.room.update).not.toHaveBeenCalled();
      expect(realtime.publish).not.toHaveBeenCalled();
    });

    it("records the source so membership can be resolved later", async () => {
      prisma.room.findUnique.mockResolvedValue(null);
      prisma.room.create.mockResolvedValue(linkedRoom());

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

    it("follows the source resource when it is renamed", async () => {
      const existing = linkedRoom();
      prisma.room.findUnique.mockResolvedValue(existing);
      prisma.room.update.mockResolvedValue(linkedRoom({ title: "Sardinia" }));

      await service.openLinked("trip", "trip-9", "Sardinia", "owner-1");

      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: existing.id },
        data: { title: "Sardinia", createdBy: "owner-1" },
      });
      // Null actor: nobody renamed the chat, the trip was renamed.
      expect(realtime.publish).toHaveBeenCalledWith(`room:${existing.id}`, {
        type: "room.renamed",
        actorUserId: null,
        roomId: existing.id,
      });
    });

    it("re-asserts the owner of record without announcing a rename", async () => {
      // Frozen createdBy is what made honouring it for a linked room unsafe.
      // A backfill can rebuild it precisely because this call re-asserts it.
      const existing = linkedRoom({ createdBy: "stale-owner" });
      prisma.room.findUnique.mockResolvedValue(existing);
      prisma.room.update.mockResolvedValue(linkedRoom());

      await service.openLinked("trip", "trip-9", "Iceland", "owner-1");

      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: existing.id },
        data: { createdBy: "owner-1" },
      });
      expect(realtime.publish).not.toHaveBeenCalled();
    });
  });

  describe("deleteLinked", () => {
    it("deletes the room and tells anyone watching", async () => {
      const room = makeRoom({
        kind: "LINKED",
        sourceType: "trip",
        sourceId: "trip-9",
      });
      prisma.room.findUnique.mockResolvedValue(room);

      await service.deleteLinked("trip", "trip-9");

      expect(prisma.room.delete).toHaveBeenCalledWith({
        where: { id: room.id },
      });
      expect(authorizer.invalidate).toHaveBeenCalledWith(`room:${room.id}`);
      expect(realtime.publish).toHaveBeenCalledWith(`room:${room.id}`, {
        type: "room.deleted",
        actorUserId: null,
        roomId: room.id,
      });
    });

    it("treats a source with no room as already closed", async () => {
      // The caller deletes best-effort and may retry, so a second call must not
      // be an error.
      prisma.room.findUnique.mockResolvedValue(null);

      await expect(
        service.deleteLinked("trip", "gone"),
      ).resolves.toBeUndefined();
      expect(prisma.room.delete).not.toHaveBeenCalled();
    });
  });

  describe("rename", () => {
    it("refuses a linked room", async () => {
      // A trip's owner is admin of its chat, so without this they could rename
      // it — and the next openLinked would put the trip's name straight back.
      membership.requireAdmin.mockResolvedValue(
        makeRoom({ kind: "LINKED", sourceType: "trip", sourceId: "trip-9" }),
      );

      await expect(
        service.rename("room-1", "owner-1", "Something else"),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.room.update).not.toHaveBeenCalled();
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
    it("lets every member of a linked room write, whatever their share says", async () => {
      // Must agree with RoomMembershipService.access: the client enables the
      // composer from this roster.
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({
          kind: "LINKED",
          sourceType: "trip",
          sourceId: "trip-9",
          createdBy: "owner-1",
        }),
        access: { member: true, write: true, admin: false },
      });
      sharing.members.mockResolvedValue([
        {
          id: "s1",
          granteeUserId: "user-2",
          granteeUsername: "bo",
          permWrite: false,
          permGrant: false,
        },
      ]);
      users.findUsername.mockResolvedValue("ann");

      const members = await service.members("room-1", "user-2");

      expect(members.find((m) => m.userId === "user-2")?.write).toBe(true);
    });

    it("keeps a read-only share read-only in a group room", async () => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ createdBy: "owner-1" }),
        access: { member: true, write: false, admin: false },
      });
      sharing.members.mockResolvedValue([
        {
          id: "s1",
          granteeUserId: "user-2",
          granteeUsername: "bo",
          permWrite: false,
          permGrant: false,
        },
      ]);
      users.findUsername.mockResolvedValue("ann");

      const members = await service.members("room-1", "user-2");

      expect(members.find((m) => m.userId === "user-2")?.write).toBe(false);
    });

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

  describe("rosters", () => {
    /** nexus-sharing's batch answer for one resource. */
    function roster(
      resourceType: string,
      resourceId: string,
      members: {
        granteeUserId: string;
        granteeUsername: string;
        permWrite: boolean;
        permGrant: boolean;
      }[],
      memberCount = members.length,
    ) {
      return {
        resourceType,
        resourceId,
        memberCount,
        members: members.map((m, i) => ({ id: `s${i}`, ...m })),
      };
    }

    it("collapses every DM into one query and one name lookup", async () => {
      prisma.roomMember.findMany.mockResolvedValue([
        { roomId: "dm-1", userId: "user-1" },
        { roomId: "dm-1", userId: "user-2" },
        { roomId: "dm-2", userId: "user-1" },
        { roomId: "dm-2", userId: "user-3" },
      ] as never);
      users.findUsernames.mockResolvedValue(
        new Map([
          ["user-1", "ann"],
          ["user-2", "bo"],
          ["user-3", "cy"],
        ]),
      );

      const out = await service.rosters(
        [
          makeRoom({ id: "dm-1", kind: "DM", dmKey: "a" }),
          makeRoom({ id: "dm-2", kind: "DM", dmKey: "b" }),
        ],
        5,
      );

      // Two rooms, still one round trip each for rows and names.
      expect(prisma.roomMember.findMany).toHaveBeenCalledTimes(1);
      expect(users.findUsernames).toHaveBeenCalledTimes(1);
      expect(out.get("dm-1")!.count).toBe(2);
      expect(out.get("dm-1")!.members.map((m) => m.username)).toEqual([
        "ann",
        "bo",
      ]);
      expect(sharing.rosters).not.toHaveBeenCalled();
    });

    it("asks nexus-sharing once for every shared room", async () => {
      sharing.rosters.mockResolvedValue([]);
      users.findUsernames.mockResolvedValue(new Map());

      await service.rosters(
        [
          makeRoom({ id: "group-1" }),
          makeRoom({ id: "group-2" }),
          makeRoom({
            id: "linked-1",
            kind: "LINKED",
            sourceType: "trip",
            sourceId: "trip-9",
          }),
        ],
        5,
      );

      expect(sharing.rosters).toHaveBeenCalledTimes(1);
      // A linked room's roster is its source resource's.
      expect(sharing.rosters).toHaveBeenCalledWith(
        [
          { resourceType: "room", resourceId: "group-1" },
          { resourceType: "room", resourceId: "group-2" },
          { resourceType: "trip", resourceId: "trip-9" },
        ],
        5,
      );
      expect(sharing.members).not.toHaveBeenCalled();
    });

    it("lets every member of a linked room write, and only there", async () => {
      const bo = {
        granteeUserId: "user-2",
        granteeUsername: "bo",
        permWrite: false,
        permGrant: false,
      };
      sharing.rosters.mockResolvedValue([
        roster("trip", "trip-9", [bo]),
        roster("room", "group-1", [bo]),
      ]);
      users.findUsernames.mockResolvedValue(new Map());

      const out = await service.rosters(
        [
          makeRoom({
            id: "linked-1",
            kind: "LINKED",
            sourceType: "trip",
            sourceId: "trip-9",
          }),
          makeRoom({ id: "group-1" }),
        ],
        5,
      );

      const write = (roomId: string) =>
        out.get(roomId)?.members.find((m) => m.userId === "user-2")?.write;
      expect(write("linked-1")).toBe(true);
      expect(write("group-1")).toBe(false);
    });

    it("counts the creator, who holds no share, and keeps the facepile short", async () => {
      sharing.rosters.mockResolvedValue([
        roster(
          "room",
          "room-1",
          [
            {
              granteeUserId: "user-2",
              granteeUsername: "bo",
              permWrite: true,
              permGrant: false,
            },
          ],
          9,
        ),
      ]);
      users.findUsernames.mockResolvedValue(new Map([["owner-1", "ann"]]));

      const out = await service.rosters(
        [makeRoom({ createdBy: "owner-1" })],
        1,
      );

      expect(out.get("room-1")).toEqual({
        count: 10,
        members: [
          { userId: "owner-1", username: "ann", write: true, admin: true },
        ],
      });
    });

    it("degrades to empty rosters rather than failing the list", async () => {
      sharing.rosters.mockRejectedValue(new Error("sharing is down"));
      users.findUsernames.mockResolvedValue(new Map());

      const out = await service.rosters(
        [makeRoom({ id: "room-1" }), makeRoom({ id: "room-2" })],
        5,
      );

      // A missing facepile is a worse room list, not a broken page.
      expect(out.get("room-1")).toEqual({ count: 0, members: [] });
      expect(out.has("room-2")).toBe(true);
    });
  });

  describe("addMember", () => {
    beforeEach(() => {
      membership.requireAdmin.mockResolvedValue(
        makeRoom({ createdBy: "owner-1" }),
      );
    });

    it("grants the share with the room's creator as owner, not the inviter", async () => {
      await service.addMember("room-1", "member-1", "newbie");

      // nexus-sharing cannot know who opened a room; left to itself it would
      // make whoever granted first the owner of record.
      expect(sharing.grant).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceType: "room",
          resourceId: "room-1",
          ownerUserId: "owner-1",
          granteeUsername: "newbie",
        }),
      );
    });

    it("invites without grant rights by default", async () => {
      await service.addMember("room-1", "owner-1", "newbie");

      expect(sharing.grant).toHaveBeenCalledWith(
        expect.objectContaining({ grant: false }),
      );
    });

    it("can invite someone who may invite others", async () => {
      await service.addMember("room-1", "owner-1", "newbie", true);

      expect(sharing.grant).toHaveBeenCalledWith(
        expect.objectContaining({ grant: true }),
      );
    });

    it("drops the cached authorization so the invitee can subscribe at once", async () => {
      await service.addMember("room-1", "owner-1", "newbie");

      expect(authorizer.invalidate).toHaveBeenCalledWith("room:room-1");
    });

    it("tells the room its roster changed", async () => {
      await service.addMember("room-1", "owner-1", "newbie");

      expect(realtime.publish).toHaveBeenCalledWith(
        "room:room-1",
        expect.objectContaining({ type: "room.members.changed" }),
      );
    });

    it("surfaces an unknown username as a 404, not a 500", async () => {
      sharing.grant.mockRejectedValue(
        new NotFoundException('User "ghost" not found'),
      );

      // Blaming the server for the user's typo leaves the UI nothing to show.
      await expect(
        service.addMember("room-1", "owner-1", "ghost"),
      ).rejects.toThrow(NotFoundException);
    });

    it("refuses on a linked room", async () => {
      membership.requireAdmin.mockResolvedValue(
        makeRoom({ kind: "LINKED", sourceType: "trip", sourceId: "trip-9" }),
      );

      // Its roster is the trip's; an invite here would have to be an invite to
      // the trip, which belongs to the service that owns it.
      await expect(
        service.addMember("room-1", "owner-1", "newbie"),
      ).rejects.toThrow(BadRequestException);
      expect(sharing.grant).not.toHaveBeenCalled();
    });

    it("refuses on a DM", async () => {
      membership.requireAdmin.mockResolvedValue(
        makeRoom({ kind: "DM", dmKey: "abc" }),
      );

      await expect(
        service.addMember("room-1", "user-1", "newbie"),
      ).rejects.toThrow(BadRequestException);
    });

    it("refuses someone without admin", async () => {
      membership.requireAdmin.mockRejectedValue(new ForbiddenException());

      await expect(
        service.addMember("room-1", "member-2", "newbie"),
      ).rejects.toThrow(ForbiddenException);
      expect(sharing.grant).not.toHaveBeenCalled();
    });
  });

  describe("setMemberAccess", () => {
    beforeEach(() => {
      membership.requireAdmin.mockResolvedValue(
        makeRoom({ createdBy: "owner-1" }),
      );
    });

    it("changes the member's existing share by id, never re-granting it", async () => {
      await service.setMemberAccess("room-1", "owner-1", "member-2", true);

      // A re-grant is refused for an active member (TKT-116), so the toggle
      // has to edit the share it already has.
      expect(sharing.updateGrant).toHaveBeenCalledWith({
        resourceType: "room",
        resourceId: "room-1",
        granteeUserId: "member-2",
        grant: true,
      });
      expect(sharing.grant).not.toHaveBeenCalled();
    });

    it("refuses to touch the room's owner", async () => {
      // They hold no share to change, and their rights do not come from one.
      await expect(
        service.setMemberAccess("room-1", "owner-1", "owner-1", false),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe("removeMember revokes the share, not just the local row", () => {
    beforeEach(() => {
      membership.requireAccess.mockResolvedValue({
        room: makeRoom({ createdBy: "owner-1" }),
        access: { member: true, write: true, admin: true },
      });
    });

    it("revokes in nexus-sharing", async () => {
      await service.removeMember("room-1", "owner-1", "member-2");

      // Deleting only the local row would leave them a member: access()
      // resolves a group room through nexus-sharing, not through RoomMember.
      expect(sharing.revoke).toHaveBeenCalledWith("room", "room-1", "member-2");
    });

    it("does not delete the local row if the revoke fails", async () => {
      sharing.revoke.mockRejectedValue(new Error("sharing is down"));

      await expect(
        service.removeMember("room-1", "owner-1", "member-2"),
      ).rejects.toThrow();
      // Better to fail loudly than to leave the two disagreeing about who belongs.
      expect(prisma.roomMember.deleteMany).not.toHaveBeenCalled();
    });

    it("refuses to remove the room's owner", async () => {
      await expect(
        service.removeMember("room-1", "owner-1", "owner-1"),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe("list", () => {
    it("pages by last activity, with the id as tie-breaker", async () => {
      prisma.roomMember.findMany.mockResolvedValue([]);
      sharing.grantedTo.mockResolvedValue([]);
      prisma.room.findMany.mockResolvedValue([
        { id: "r-1" },
        { id: "r-2" },
        { id: "r-3" },
      ] as never);

      const page = await service.list("user-1", { cursor: "r-0", limit: 2 });

      expect(prisma.room.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: 3,
          cursor: { id: "r-0" },
          skip: 1,
        }),
      );
      expect(page).toEqual({
        items: [{ id: "r-1" }, { id: "r-2" }],
        nextCursor: "r-2",
      });
    });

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

      await service.list("user-1", {});

      const where = prisma.room.findMany.mock.calls[0]![0]!.where as {
        OR: unknown[];
      };
      expect(where.OR).toEqual([
        { id: { in: ["dm-1", "group-1"] } },
        { createdBy: "user-1" },
        { sourceType: "trip", sourceId: "trip-9" },
      ]);
    });

    it("takes only DM rows from the local table, so a removed member's stale row grants nothing", async () => {
      prisma.roomMember.findMany.mockResolvedValue([]);
      sharing.grantedTo.mockResolvedValue([]);
      prisma.room.findMany.mockResolvedValue([]);

      await service.list("user-1", {});

      expect(prisma.roomMember.findMany).toHaveBeenCalledWith({
        where: { userId: "user-1", room: { kind: "DM" } },
        select: { roomId: true },
      });
    });
  });
});
