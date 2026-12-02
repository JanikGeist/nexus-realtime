import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { Room } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SharingClient } from "../sharing/sharing.client";
import { AccessCache } from "../realtime/access-cache";
import { TopicAuthorizer } from "../realtime/topic-authorizer";
import { roomTopic } from "./room-topic";

/** What a given user may do in a given room. */
export interface RoomAccess {
  member: boolean;
  /** May post. Always true for a member of a linked room. */
  write: boolean;
  /** May invite and remove others. Always false in a DM — there is nobody to add. */
  admin: boolean;
}

const NO_ACCESS: RoomAccess = { member: false, write: false, admin: false };

/**
 * Who belongs in a room, resolved from whichever authority owns it.
 *
 * Two authorities, by room kind:
 *
 * - DM — the pair itself, held locally. A fixed two-person conversation has no
 *   invites, no roles and nothing to revoke, so routing it through a sharing
 *   service would be machinery around an empty question.
 * - GROUP and LINKED — nexus-sharing, live, on every check. A GROUP room is a
 *   `room` share; a LINKED room defers wholesale to the resource it was opened
 *   for, so a trip's chat has exactly the trip's members.
 *
 * The local RoomMember table is never consulted for authority on the latter two.
 * It carries read cursors and mute settings, which is state, and state that can
 * be rebuilt from nothing cannot drift from the truth.
 *
 * nexus-sharing's answer for a group or linked room is kept for 60 s when it
 * admits someone (never when it refuses), so a burst of chat requests asks it
 * once. The cache hangs off the TopicAuthorizer: a roster change made here, or
 * nexus-sharing's share-revoked event, clears it like the hub's own.
 */
@Injectable()
export class RoomMembershipService {
  private readonly cache = new AccessCache<RoomAccess>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sharing: SharingClient,
    authorizer: TopicAuthorizer,
  ) {
    authorizer.attach(this.cache);
  }

  async access(room: Room, userId: string): Promise<RoomAccess> {
    if (room.kind === "DM") {
      const member = await this.prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId: room.id, userId } },
      });
      return member ? { member: true, write: true, admin: false } : NO_ACCESS;
    }

    // A group room's creator holds no share of their own: nexus-sharing records
    // grantees, and an owner is not a grantee, so asking it about them returns
    // "not a member" until they have invited someone. Chat opened the room and
    // knows who did, so it answers here rather than through a lookup that
    // structurally cannot know.
    //
    // Deliberately not extended to LINKED rooms. Their roster is the source
    // resource's, and honouring createdBy there would mint one membership that
    // removing someone from the trip could never take away.
    if (room.kind === "GROUP" && room.createdBy === userId) {
      return { member: true, write: true, admin: true };
    }

    const topic = roomTopic(room.id);
    const cached = this.cache.get(topic, userId);
    if (cached) return cached;

    const { resourceType, resourceId } = this.authorityFor(room);
    const check = await this.sharing.check(resourceType, resourceId, userId);
    if (!check.member) return NO_ACCESS;

    const access: RoomAccess = {
      member: true,
      // Everyone in a linked room may speak. `permWrite` on the source resource
      // governs the resource — on a trip it means "may propose and vote" — and
      // that is a different question from taking part in the conversation about
      // it. For a linked room, being in it and being able to talk in it are the
      // same fact.
      write: room.kind === "LINKED" || check.owner || check.permWrite,
      // A linked room's admin rights follow the source resource: whoever may
      // add people to the trip may add them to its chat, and nobody else.
      admin: check.owner || check.permGrant,
    };
    this.cache.set(topic, userId, access);
    return access;
  }

  /** The room, if this user may see it at all. */
  async requireAccess(
    roomId: string,
    userId: string,
  ): Promise<{ room: Room; access: RoomAccess }> {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    // 404 rather than 403 on a room you are not in, so membership of a room you
    // cannot see is not something you can probe for.
    if (!room) throw new NotFoundException("Room not found");

    const access = await this.access(room, userId);
    if (!access.member) throw new NotFoundException("Room not found");

    return { room, access };
  }

  async requireWrite(roomId: string, userId: string): Promise<Room> {
    const { room, access } = await this.requireAccess(roomId, userId);
    if (!access.write)
      throw new ForbiddenException("You cannot post in this room");
    return room;
  }

  async requireAdmin(roomId: string, userId: string): Promise<Room> {
    const { room, access } = await this.requireAccess(roomId, userId);
    if (!access.admin)
      throw new ForbiddenException("You cannot manage this room");
    return room;
  }

  /**
   * Every user id in a room, for fan-out.
   *
   * DM members come from the local pair; everything else from nexus-sharing,
   * whose projection includes grantees but not the resource owner — so the
   * owner is added back here rather than being silently left out of their own
   * room's notifications.
   */
  async memberIds(room: Room): Promise<string[]> {
    if (room.kind === "DM") {
      const members = await this.prisma.roomMember.findMany({
        where: { roomId: room.id },
        select: { userId: true },
      });
      return members.map((m) => m.userId);
    }

    const { resourceType, resourceId } = this.authorityFor(room);
    const members = await this.sharing.members(resourceType, resourceId);
    const ids = new Set(members.map((m) => m.granteeUserId));
    ids.add(room.createdBy);
    return [...ids];
  }

  /**
   * Which resource nexus-sharing should be asked about.
   *
   * A GROUP room is its own resource; a LINKED room is a view onto someone
   * else's. Falling back to the room's own id for a LINKED row missing its
   * source would silently make it a private group, so it is treated as the
   * inconsistency it is.
   */
  private authorityFor(room: Room): {
    resourceType: string;
    resourceId: string;
  } {
    if (room.kind !== "LINKED")
      return { resourceType: "room", resourceId: room.id };

    if (!room.sourceType || !room.sourceId) {
      throw new NotFoundException("Room not found");
    }
    return { resourceType: room.sourceType, resourceId: room.sourceId };
  }
}
