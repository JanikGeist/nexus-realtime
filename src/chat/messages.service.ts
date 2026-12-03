import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import type { Message, Room } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { RealtimeService } from "../realtime/realtime.service";
import { NotificationsClient } from "../notifications/notifications.client";
import { RoomMembershipService } from "./room-membership.service";
import { RoomsService } from "./rooms.service";
import { roomTopic } from "./room-topic";
import type { CreateMessageDto } from "./dto/create-message.dto";
import type { QueryMessagesDto } from "./dto/query-messages.dto";

/** A message as it leaves the API: seq is a string, because JSON has no BigInt. */
export interface MessageView {
  id: string;
  roomId: string;
  seq: string;
  senderId: string;
  body: string | null;
  replyToId: string | null;
  editedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
}

export function toMessageView(message: Message): MessageView {
  const deleted = message.deletedAt !== null;
  return {
    id: message.id,
    roomId: message.roomId,
    seq: message.seq.toString(),
    senderId: message.senderId,
    // A tombstone keeps its place in the transcript so replies still resolve,
    // but its text is not something a deletion should leave lying around.
    body: deleted ? null : message.body,
    replyToId: message.replyToId,
    editedAt: message.editedAt?.toISOString() ?? null,
    deletedAt: message.deletedAt?.toISOString() ?? null,
    createdAt: message.createdAt.toISOString(),
  };
}

const DEFAULT_LIMIT = 50;

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly membership: RoomMembershipService,
    private readonly rooms: RoomsService,
    private readonly realtime: RealtimeService,
    private readonly notifications: NotificationsClient,
  ) {}

  /**
   * A page of a room's transcript.
   *
   * Paged on `seq` rather than createdAt because two messages written in the
   * same millisecond must still page deterministically. `after` exists for the
   * gap the replay buffer admits it cannot fill.
   */
  async list(
    roomId: string,
    userId: string,
    query: QueryMessagesDto,
  ): Promise<MessageView[]> {
    await this.membership.requireAccess(roomId, userId);
    const limit = query.limit ?? DEFAULT_LIMIT;

    if (query.after) {
      const messages = await this.prisma.message.findMany({
        where: { roomId, seq: { gt: BigInt(query.after) } },
        orderBy: { seq: "asc" },
        take: limit,
      });
      return messages.map(toMessageView);
    }

    const messages = await this.prisma.message.findMany({
      where: {
        roomId,
        ...(query.before ? { seq: { lt: BigInt(query.before) } } : {}),
      },
      orderBy: { seq: "desc" },
      take: limit,
    });

    // Newest-first is the efficient way to read a transcript's tail; oldest-first
    // is the way to render it.
    return messages.reverse().map(toMessageView);
  }

  async create(
    roomId: string,
    userId: string,
    dto: CreateMessageDto,
  ): Promise<MessageView> {
    const room = await this.membership.requireWrite(roomId, userId);

    if (dto.replyToId) {
      const parent = await this.prisma.message.findFirst({
        where: { id: dto.replyToId, roomId },
      });
      // Scoped to the room, so a reply cannot be used to confirm that a message
      // exists in a room the sender cannot see.
      if (!parent)
        throw new NotFoundException("Message being replied to was not found");
    }

    const message = await this.prisma.message.create({
      data: {
        roomId,
        senderId: userId,
        body: dto.body,
        replyToId: dto.replyToId ?? null,
      },
    });

    // Bumped so the room list can order by recency without aggregating messages.
    await this.prisma.room.update({
      where: { id: roomId },
      data: { updatedAt: new Date() },
    });
    await this.rooms.ensureLocalMember(roomId, userId);

    this.realtime.publish(roomTopic(roomId), {
      type: "message.created",
      actorUserId: userId,
      roomId,
      messageId: message.id,
      seq: message.seq.toString(),
    });

    void this.notifyAbsent(room, message, userId);
    return toMessageView(message);
  }

  async update(
    roomId: string,
    messageId: string,
    userId: string,
    body: string,
  ): Promise<MessageView> {
    const existing = await this.requireOwnMessage(roomId, messageId, userId);
    if (existing.deletedAt) {
      throw new ForbiddenException("A deleted message cannot be edited");
    }

    const message = await this.prisma.message.update({
      where: { id: messageId },
      data: { body, editedAt: new Date() },
    });

    this.realtime.publish(roomTopic(roomId), {
      type: "message.updated",
      actorUserId: userId,
      roomId,
      messageId,
    });
    return toMessageView(message);
  }

  /**
   * Soft delete.
   *
   * The row survives as a tombstone so replies to it still resolve and everyone
   * sees the same transcript shape, but the text goes — a deletion that leaves
   * the words in the database is not one.
   */
  async remove(
    roomId: string,
    messageId: string,
    userId: string,
  ): Promise<void> {
    const existing = await this.requireOwnMessage(roomId, messageId, userId);
    if (existing.deletedAt) return;

    await this.prisma.message.update({
      where: { id: messageId },
      data: { deletedAt: new Date(), body: "" },
    });

    this.realtime.publish(roomTopic(roomId), {
      type: "message.deleted",
      actorUserId: userId,
      roomId,
      messageId,
    });
  }

  /**
   * Advances this viewer's read cursor and tells the room.
   *
   * The receipt carries the ids directly rather than making subscribers
   * re-fetch, which is the one place the "ids, not rows" rule is worth breaking:
   * a fetch per receipt would cost more than the receipt it is fetching.
   */
  async markRead(
    roomId: string,
    userId: string,
    messageId: string,
  ): Promise<void> {
    await this.membership.requireAccess(roomId, userId);

    // Only its position: the body is up to a TEXT column of nothing we need.
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, roomId },
      select: { seq: true },
    });
    if (!message) throw new NotFoundException("Message not found");

    const existing = await this.prisma.roomMember.findUnique({
      where: { roomId_userId: { roomId, userId } },
      select: { lastReadMessageId: true },
    });

    // Cursors only move forward: an older tab catching up must not walk back a
    // receipt everyone has already seen.
    if (existing?.lastReadMessageId) {
      const current = await this.prisma.message.findUnique({
        where: { id: existing.lastReadMessageId },
        select: { seq: true },
      });
      if (current && current.seq >= message.seq) return;
    }

    await this.prisma.roomMember.upsert({
      where: { roomId_userId: { roomId, userId } },
      create: {
        roomId,
        userId,
        lastReadMessageId: messageId,
        lastReadAt: new Date(),
      },
      update: { lastReadMessageId: messageId, lastReadAt: new Date() },
    });

    this.realtime.publish(roomTopic(roomId), {
      type: "message.read",
      actorUserId: userId,
      roomId,
      messageId,
      seq: message.seq.toString(),
    });
  }

  /** How many messages this user has not read, per room. */
  async unreadCounts(
    roomIds: string[],
    userId: string,
  ): Promise<Record<string, number>> {
    if (roomIds.length === 0) return {};

    const members = await this.prisma.roomMember.findMany({
      where: { userId, roomId: { in: roomIds } },
      select: { roomId: true, lastReadMessageId: true },
    });
    const cursorIds = members
      .map((m) => m.lastReadMessageId)
      .filter((id): id is string => id !== null);

    const cursors = await this.prisma.message.findMany({
      where: { id: { in: cursorIds } },
      select: { id: true, seq: true },
    });
    const seqById = new Map(cursors.map((c) => [c.id, c.seq]));
    const seqByRoom = new Map(
      members.map((m) => [
        m.roomId,
        m.lastReadMessageId ? (seqById.get(m.lastReadMessageId) ?? 0n) : 0n,
      ]),
    );

    // One grouped count for every room, each from its own cursor, rather than
    // a count query per room.
    const grouped = await this.prisma.message.groupBy({
      by: ["roomId"],
      where: {
        deletedAt: null,
        // Your own messages are never unread to you.
        senderId: { not: userId },
        OR: roomIds.map((roomId) => ({
          roomId,
          seq: { gt: seqByRoom.get(roomId) ?? 0n },
        })),
      },
      _count: { _all: true },
    });

    const counts: Record<string, number> = Object.fromEntries(
      roomIds.map((roomId) => [roomId, 0]),
    );
    for (const row of grouped) counts[row.roomId] = row._count._all;
    return counts;
  }

  private async requireOwnMessage(
    roomId: string,
    messageId: string,
    userId: string,
  ): Promise<Message> {
    await this.membership.requireAccess(roomId, userId);

    const message = await this.prisma.message.findFirst({
      where: { id: messageId, roomId },
    });
    if (!message) throw new NotFoundException("Message not found");
    if (message.senderId !== userId) {
      throw new ForbiddenException("You can only change your own messages");
    }
    return message;
  }

  /**
   * Pushes to members who are not watching the room right now.
   *
   * Presence is the filter: someone with the room open has already seen it, and
   * a notification for a message they are looking at is noise. Failures are
   * swallowed — a message that was written must not fail because a push did.
   */
  private async notifyAbsent(
    room: Room,
    message: Message,
    senderId: string,
  ): Promise<void> {
    const topic = roomTopic(room.id);

    try {
      const [memberIds, muted] = await Promise.all([
        this.membership.memberIds(room),
        this.prisma.roomMember.findMany({
          where: { roomId: room.id, mutedUntil: { gt: new Date() } },
          select: { userId: true },
        }),
      ]);
      const mutedIds = new Set(muted.map((m) => m.userId));

      const recipients = memberIds.filter(
        (id) =>
          id !== senderId &&
          !mutedIds.has(id) &&
          !this.realtime.isPresent(topic, id),
      );

      const title = room.title ?? "New message";
      const body = message.body.slice(0, 140);

      await Promise.all(
        recipients.map((recipientUserId) =>
          this.notifications.send({
            recipientUserId,
            channels: ["browser", "ntfy"],
            title,
            body,
            // One key per room, so a busy conversation collapses into a single
            // running notification rather than one per message.
            contextKey: `chat:${room.id}`,
            data: { roomId: room.id, messageId: message.id },
          }),
        ),
      );
    } catch (err: unknown) {
      // A message that was written must not fail because its push did.
      this.logger.warn(
        `Notification fan-out failed for room ${room.id}: ${String(err)}`,
      );
    }
  }
}
