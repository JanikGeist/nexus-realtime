import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import {
  EVENTS_EXCHANGE,
  MessageConsumers,
  PoisonMessageError,
} from "@janikgeist/nexus-messaging";
import { PrismaService } from "../prisma/prisma.service";

/** Published by nexus-user after an admin deleted a user. */
export const USER_DELETED = "user.user.deleted";

/**
 * Stands in for a deleted user on content that is kept for the others in a
 * conversation. Not a member of any room, so clients show it as an unknown
 * sender rather than as anyone real.
 */
export const DELETED_USER_ID = "00000000-0000-0000-0000-000000000000";

export interface UserDeleted {
  /** The deleted user's Keycloak sub. */
  userId: string;
}

/**
 * Applies the TKT-15 decision for chat: group and linked rooms the user
 * created go, for everyone; their messages in other rooms and DMs stay, with
 * the sender anonymised; their memberships, read cursors and mutes go.
 */
@Injectable()
export class UserCleanupConsumer implements OnModuleInit {
  private readonly logger = new Logger(UserCleanupConsumer.name);

  constructor(
    private readonly consumers: MessageConsumers,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.consumers.register<UserDeleted>({
      purpose: "user-cleanup",
      bindings: [{ exchange: EVENTS_EXCHANGE, routingKey: USER_DELETED }],
      validate: toUserDeleted,
      handle: async ({ data }) => {
        const r = await this.removeUser(data.userId);
        this.logger.log(
          `user ${data.userId} deleted: removed ${r.rooms} room(s) and ${r.memberships} membership(s), anonymised ${r.messages} message(s)`,
        );
      },
    });
  }

  /** Idempotent: a second run finds nothing left keyed by the user. */
  removeUser(
    userId: string,
  ): Promise<{ rooms: number; messages: number; memberships: number }> {
    return this.prisma.$transaction(async (tx) => {
      // Members and messages cascade with the room. DMs are kept: the other
      // person still has the conversation.
      const rooms = await tx.room.deleteMany({
        where: { createdBy: userId, kind: { in: ["GROUP", "LINKED"] } },
      });
      const messages = await tx.message.updateMany({
        where: { senderId: userId },
        data: { senderId: DELETED_USER_ID },
      });
      const memberships = await tx.roomMember.deleteMany({
        where: { userId },
      });
      await tx.room.updateMany({
        where: { createdBy: userId },
        data: { createdBy: DELETED_USER_ID },
      });
      return {
        rooms: rooms.count,
        messages: messages.count,
        memberships: memberships.count,
      };
    });
  }
}

export function toUserDeleted(data: unknown): UserDeleted {
  const userId = (data as { userId?: unknown } | null)?.userId;
  if (typeof userId !== "string" || userId === "") {
    throw new PoisonMessageError("user.user.deleted without a userId");
  }
  if (userId === DELETED_USER_ID) {
    throw new PoisonMessageError(
      "refusing to clean up the deleted-user stand-in",
    );
  }
  return { userId };
}
