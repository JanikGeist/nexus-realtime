import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import type { Room } from "@prisma/client";
import {
  type Page,
  type PageQueryDto,
  pageArgs,
  toPage,
} from "../common/page.dto";
import { PrismaService } from "../prisma/prisma.service";
import { SharingClient, type ResourceRoster } from "../sharing/sharing.client";
import { UserClient } from "../user/user.client";
import { RealtimeService } from "../realtime/realtime.service";
import { TopicAuthorizer } from "../realtime/topic-authorizer";
import { RoomMembershipService } from "./room-membership.service";
import { roomTopic } from "./room-topic";
import type { CreateRoomDto } from "./dto/create-room.dto";

/** One person on a room, as the API renders them. */
export interface RoomMemberView {
  userId: string;
  username: string | null;
  write: boolean;
  admin: boolean;
}

/** A room's member count and the first few members, for the room list. */
export interface RoomRoster {
  count: number;
  members: RoomMemberView[];
}

/**
 * The two user ids, sorted and hashed.
 *
 * Sorted so the pair is the same key whichever of them opens it first, hashed so
 * the column is fixed width rather than two concatenated uuids, and unique so
 * "start a DM with X" is idempotent by construction rather than by a
 * find-then-create race.
 */
export function dmKeyFor(a: string, b: string): string {
  return createHash("sha256").update([a, b].sort().join(":")).digest("hex");
}

@Injectable()
export class RoomsService {
  private readonly logger = new Logger(RoomsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly membership: RoomMembershipService,
    private readonly sharing: SharingClient,
    private readonly users: UserClient,
    private readonly realtime: RealtimeService,
    private readonly authorizer: TopicAuthorizer,
  ) {}

  /**
   * Every room this user can see, most recently active first.
   *
   * Assembled from three sources, because a room's membership is deliberately
   * not all held in one place:
   *
   *  - DMs, from the local pair rows.
   *  - Group rooms, from the `room` shares this user holds.
   *  - Linked rooms, from shares on the resource they were opened for — a share
   *    on trip X is what puts trip X's chat in this list.
   *
   * Plus rooms this user created, since an owner holds no share of their own.
   * A single query spanning all of it would mean mirroring shares locally, which
   * is exactly the drift this design avoids.
   *
   * Local rows count only for DMs. A group or linked room gets a row too (read
   * cursor, mute) once someone posts or reads there, and that row outlives the
   * share when access is taken away in nexus-sharing, so treating it as access
   * kept removed members seeing the room.
   */
  async list(userId: string, query: PageQueryDto): Promise<Page<Room>> {
    const [dmRows, granted] = await Promise.all([
      this.prisma.roomMember.findMany({
        where: { userId, room: { kind: "DM" } },
        select: { roomId: true },
      }),
      this.sharing.grantedTo(userId),
    ]);

    const directIds = dmRows.map((r) => r.roomId);
    const groupIds = granted
      .filter((g) => g.resourceType === "room")
      .map((g) => g.resourceId);

    const linkedSources = granted.filter((g) => g.resourceType !== "room");

    const rows = await this.prisma.room.findMany({
      where: {
        OR: [
          { id: { in: [...directIds, ...groupIds] } },
          { createdBy: userId },
          ...linkedSources.map((g) => ({
            sourceType: g.resourceType,
            sourceId: g.resourceId,
          })),
        ],
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      ...pageArgs(query),
    });
    return toPage(rows, query, (r) => r);
  }

  async get(roomId: string, userId: string): Promise<Room> {
    const { room } = await this.membership.requireAccess(roomId, userId);
    return room;
  }

  /** Opens a group room. The creator becomes its owner in nexus-sharing. */
  async createGroup(userId: string, dto: CreateRoomDto): Promise<Room> {
    const room = await this.prisma.room.create({
      data: { kind: "GROUP", title: dto.title, createdBy: userId },
    });
    await this.ensureLocalMember(room.id, userId);

    // nexus-sharing refuses a share for a resource whose owner it was never
    // told about. Invites from here name the owner explicitly, so this matters
    // for nexus-sharing's own view of the room (POST /shares, the owner audit).
    // Fire-and-forget is safe because `access()` shortcuts a group room's
    // creator locally: the room stays usable either way.
    void this.sharing
      .setResourceOwner("room", room.id, userId)
      .catch((err: unknown) => {
        this.logger.warn(
          `Failed to register ownership of room ${room.id}: ${String(err)}`,
        );
      });

    return room;
  }

  /**
   * The DM between these two, opening it if it does not exist.
   *
   * Idempotent on dmKey, so two people starting a conversation with each other
   * at the same moment end up in the same room rather than two half-populated
   * ones.
   */
  async openDm(userId: string, otherUserId: string): Promise<Room> {
    if (userId === otherUserId) {
      throw new BadRequestException(
        "Cannot open a direct message with yourself",
      );
    }

    const dmKey = dmKeyFor(userId, otherUserId);
    const existing = await this.prisma.room.findUnique({ where: { dmKey } });
    if (existing) return existing;

    return this.prisma.room.create({
      data: {
        kind: "DM",
        createdBy: userId,
        dmKey,
        members: {
          create: [{ userId }, { userId: otherUserId }],
        },
      },
    });
  }

  /**
   * The room for a resource in another service, opening it if it does not exist.
   *
   * Idempotent on (sourceType, sourceId) so the owning service can call it
   * freely — on trip creation, on the first message, on a retry after a failed
   * deploy — without ever ending up with two rooms for one trip.
   *
   * Re-assertable, not merely find-or-create: the source service owns the
   * room's title and its owner of record, so a second call updates them rather
   * than being ignored. That is what keeps a renamed trip's chat from drifting,
   * and what lets a backfill rebuild `createdBy` instead of leaving it frozen
   * at whatever was true the day the room was opened.
   */
  async openLinked(
    sourceType: string,
    sourceId: string,
    title: string | null,
    createdBy: string,
  ): Promise<Room> {
    const existing = await this.prisma.room.findUnique({
      where: { sourceType_sourceId: { sourceType, sourceId } },
    });

    if (existing) {
      const renamed = title !== null && title !== existing.title;
      if (!renamed && existing.createdBy === createdBy) return existing;

      const updated = await this.prisma.room.update({
        where: { id: existing.id },
        data: { ...(renamed ? { title } : {}), createdBy },
      });

      // Null actor: nobody renamed the chat, the resource it belongs to was
      // renamed. Open panels re-read the room on this rather than showing a
      // title the trip no longer has.
      if (renamed) {
        this.realtime.publish(roomTopic(updated.id), {
          type: "room.renamed",
          actorUserId: null,
          roomId: updated.id,
        });
      }

      return updated;
    }

    return this.prisma.room.create({
      data: { kind: "LINKED", title, createdBy, sourceType, sourceId },
    });
  }

  /**
   * Closes the room for a source resource that no longer exists.
   *
   * The one roster change a linked room cannot read from nexus-sharing. Every
   * other membership question resolves live against the source; "the source is
   * gone" does not, because there is nothing left to ask.
   *
   * Hard delete — members and messages cascade. A soft `closedAt` would be a
   * second lifecycle to reason about, and the owning service's own delete has
   * already told the user everything goes.
   *
   * Idempotent: nothing to delete is success, so the caller may retry.
   */
  async deleteLinked(sourceType: string, sourceId: string): Promise<void> {
    const room = await this.prisma.room.findUnique({
      where: { sourceType_sourceId: { sourceType, sourceId } },
    });
    if (!room) return;

    await this.prisma.room.delete({ where: { id: room.id } });

    // Belt and braces. RoomTopicResolver.mayRead already returns false for a
    // room that is gone, so an open stream would drop the topic at its next
    // recheck regardless; this makes it immediate.
    this.authorizer.invalidate(roomTopic(room.id));
    this.realtime.publish(roomTopic(room.id), {
      type: "room.deleted",
      actorUserId: null,
      roomId: room.id,
    });
  }

  async rename(roomId: string, userId: string, title: string): Promise<Room> {
    const room = await this.membership.requireAdmin(roomId, userId);
    if (room.kind === "DM") {
      throw new BadRequestException("A direct message cannot be renamed");
    }
    // A trip's owner is admin of its chat, so without this they could rename it
    // — and the next openLinked would put the trip's name straight back.
    if (room.kind === "LINKED") {
      throw new BadRequestException(
        "A linked room's title follows the resource it belongs to",
      );
    }

    const updated = await this.prisma.room.update({
      where: { id: roomId },
      data: { title },
    });
    this.realtime.publish(roomTopic(roomId), {
      type: "room.renamed",
      actorUserId: userId,
      roomId,
    });
    return updated;
  }

  async members(roomId: string, userId: string) {
    const { room } = await this.membership.requireAccess(roomId, userId);

    if (room.kind === "DM") {
      const rows = await this.prisma.roomMember.findMany({
        where: { roomId },
        select: { userId: true },
      });
      // A DM's pair is stored as ids and nothing else, so unlike a shared room
      // there is no grantee username to read off the roster.
      const names = await this.users.findUsernames(rows.map((r) => r.userId));
      return rows.map((r) => ({
        userId: r.userId,
        username: names.get(r.userId) ?? null,
        write: true,
        admin: false,
      }));
    }

    const source =
      room.kind === "LINKED" && room.sourceType && room.sourceId
        ? { type: room.sourceType, id: room.sourceId }
        : { type: "room", id: room.id };

    const shares = await this.sharing.members(source.type, source.id);
    const linked = room.kind === "LINKED";
    const members = shares.map((s) => ({
      userId: s.granteeUserId,
      username: s.granteeUsername,
      // Everyone in a linked room may speak — see RoomMembershipService.access.
      // This has to agree with it: the client decides whether to enable the
      // composer from the roster, not from its own access check.
      write: linked || s.permWrite,
      admin: s.permGrant,
    }));

    // The creator holds no share of their own, so they are absent from the
    // grantee list and would otherwise be missing from their own room's roster.
    if (!members.some((m) => m.userId === room.createdBy)) {
      members.unshift({
        userId: room.createdBy,
        username: (await this.users.findUsername(room.createdBy)) ?? "",
        write: true,
        admin: true,
      });
    }

    return members;
  }

  /**
   * Member counts and the first few members of many rooms at once, for the
   * room list's facepile.
   *
   * Deliberately not members() in a loop: that re-checks access per room, which
   * the caller has already established by the fact these rooms came out of
   * list(). DMs collapse into one query and one name lookup; shared rooms into
   * one batch roster call to nexus-sharing, whatever their number.
   *
   * Rosters that fail to load degrade to empty rather than taking the whole
   * list down with them - a missing facepile is a worse room list, not a broken
   * page.
   */
  async rosters(
    rooms: Room[],
    firstMembers: number,
  ): Promise<Map<string, RoomRoster>> {
    const out = new Map<string, RoomRoster>();
    const dms = rooms.filter((r) => r.kind === "DM");
    const shared = rooms.filter((r) => r.kind !== "DM");

    if (dms.length > 0) {
      const rows = await this.prisma.roomMember.findMany({
        where: { roomId: { in: dms.map((r) => r.id) } },
        select: { roomId: true, userId: true },
      });
      const names = await this.users.findUsernames(rows.map((r) => r.userId));
      for (const dm of dms) out.set(dm.id, { count: 0, members: [] });
      for (const row of rows) {
        const roster = out.get(row.roomId);
        if (!roster) continue;
        roster.count += 1;
        roster.members.push({
          userId: row.userId,
          username: names.get(row.userId) ?? null,
          write: true,
          admin: false,
        });
      }
    }

    if (shared.length > 0) {
      const sources = shared.map((room) => this.rosterSource(room));
      let fetched: ResourceRoster[] = [];
      try {
        fetched = await this.sharing.rosters(
          sources.map((s) => ({ resourceType: s.type, resourceId: s.id })),
          firstMembers,
        );
      } catch (err: unknown) {
        this.logger.warn(`Room rosters failed to load: ${String(err)}`);
      }
      const bySource = new Map(
        fetched.map((r) => [`${r.resourceType}:${r.resourceId}`, r]),
      );

      shared.forEach((room, i) => {
        const source = sources[i]!;
        const roster = bySource.get(`${source.type}:${source.id}`);
        if (!roster) {
          out.set(room.id, { count: 0, members: [] });
          return;
        }
        const linked = room.kind === "LINKED";
        const members: RoomMemberView[] = roster.members.map((s) => ({
          userId: s.granteeUserId,
          username: s.granteeUsername,
          write: linked || s.permWrite,
          admin: s.permGrant,
        }));
        // The creator holds no share, so they are absent from the grantee
        // list and would be missing from their own room's facepile and count.
        let count = roster.memberCount;
        if (!members.some((m) => m.userId === room.createdBy)) {
          members.unshift({
            userId: room.createdBy,
            username: null,
            write: true,
            admin: true,
          });
          count += 1;
        }
        out.set(room.id, { count, members: members.slice(0, firstMembers) });
      });
    }

    // Creators were added without a name; resolve whatever is still missing in
    // one pass, from a cache that usually already holds them.
    const unnamed = [...out.values()]
      .flatMap((r) => r.members)
      .filter((m) => m.username === null)
      .map((m) => m.userId);
    if (unnamed.length > 0) {
      const names = await this.users.findUsernames(unnamed);
      for (const roster of out.values()) {
        for (const member of roster.members) {
          if (member.username === null) {
            member.username = names.get(member.userId) ?? null;
          }
        }
      }
    }

    return out;
  }

  /** Which resource a room's roster is read from. */
  private rosterSource(room: Room): { type: string; id: string } {
    return room.kind === "LINKED" && room.sourceType && room.sourceId
      ? { type: room.sourceType, id: room.sourceId }
      : { type: "room", id: room.id };
  }

  /**
   * Invites someone to a group room.
   *
   * Routed through here rather than the client calling nexus-sharing directly,
   * because only chat knows who opened a room. nexus-sharing sees a resource id
   * and nothing else, so left to itself it would make whoever granted first the
   * owner of record - including on a room they had nothing to do with.
   */
  async addMember(
    roomId: string,
    actorUserId: string,
    username: string,
    canInvite = false,
  ): Promise<void> {
    const room = await this.membership.requireAdmin(roomId, actorUserId);
    this.assertRosterIsOurs(room);

    await this.sharing.grant({
      resourceType: "room",
      resourceId: room.id,
      ownerUserId: room.createdBy,
      granteeUsername: username,
      write: true,
      grant: canInvite,
    });

    this.authorizer.invalidate(roomTopic(roomId));
    this.realtime.publish(roomTopic(roomId), {
      type: "room.members.changed",
      actorUserId,
      roomId,
    });
  }

  /** Promotes or demotes a member's ability to invite others. */
  async setMemberAccess(
    roomId: string,
    actorUserId: string,
    targetUserId: string,
    canInvite: boolean,
  ): Promise<void> {
    const room = await this.membership.requireAdmin(roomId, actorUserId);
    this.assertRosterIsOurs(room);

    if (targetUserId === room.createdBy) {
      throw new BadRequestException("The room's owner always manages it");
    }

    await this.sharing.updateGrant({
      resourceType: "room",
      resourceId: room.id,
      granteeUserId: targetUserId,
      grant: canInvite,
    });

    this.authorizer.invalidate(roomTopic(roomId), targetUserId);
    this.realtime.publish(roomTopic(roomId), {
      type: "room.members.changed",
      actorUserId,
      roomId,
    });
  }

  /**
   * Only a GROUP room has a roster of its own to change.
   *
   * A LINKED room's is the source resource's, so an invite here would have to
   * be an invite to the trip - which belongs to the service that owns it. A DM
   * is a fixed pair.
   */
  private assertRosterIsOurs(room: Room): void {
    if (room.kind === "LINKED") {
      throw new BadRequestException(
        "Membership of a linked room follows its source resource",
      );
    }
    if (room.kind === "DM") {
      throw new BadRequestException("A direct message has a fixed pair");
    }
  }

  /**
   * Removes someone, or leaves.
   *
   * Only the local membership row is touched here; the share itself is revoked
   * through nexus-sharing by the caller that owns it. A LINKED room refuses
   * outright, because its roster is the source resource's — dropping someone
   * from a trip's chat while they remain on the trip would be a state this
   * design cannot represent, and pretending otherwise would leave the two
   * disagreeing until the next authorization check silently undid it.
   */
  async removeMember(
    roomId: string,
    actorUserId: string,
    targetUserId: string,
  ): Promise<void> {
    const { room, access } = await this.membership.requireAccess(
      roomId,
      actorUserId,
    );

    this.assertRosterIsOurs(room);
    if (targetUserId !== actorUserId && !access.admin) {
      throw new ForbiddenException("You cannot manage this room");
    }
    if (targetUserId === room.createdBy) {
      throw new BadRequestException("The room's owner cannot be removed");
    }

    // The share is the authority - deleting only the local row would leave the
    // person still a member, since access() resolves through nexus-sharing.
    // Revoked first so a failure here surfaces rather than leaving the two
    // disagreeing about who belongs.
    await this.sharing.revoke("room", roomId, targetUserId);
    await this.prisma.roomMember.deleteMany({
      where: { roomId, userId: targetUserId },
    });
    this.authorizer.invalidate(roomTopic(roomId), targetUserId);
    this.realtime.publish(roomTopic(roomId), {
      type: "room.members.changed",
      actorUserId,
      roomId,
    });
  }

  /**
   * The per-user state row, created on demand.
   *
   * Called on first sight of a room rather than at invite time, because for a
   * linked room there is no invite to hook onto — the member simply appears when
   * the source resource says so.
   */
  async ensureLocalMember(roomId: string, userId: string): Promise<void> {
    await this.prisma.roomMember.upsert({
      where: { roomId_userId: { roomId, userId } },
      create: { roomId, userId },
      update: {},
    });
  }

  async requireRoom(roomId: string): Promise<Room> {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    if (!room) throw new NotFoundException("Room not found");
    return room;
  }
}
