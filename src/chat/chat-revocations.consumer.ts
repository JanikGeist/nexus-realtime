import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { EVENTS_EXCHANGE, MessageConsumers } from "@janikgeist/nexus-messaging";
import { PrismaService } from "../prisma/prisma.service";
import {
  SHARE_REVOKED,
  toShareRevoked,
  type ShareRevoked,
} from "../realtime/share-revocations.consumer";

/**
 * Drops the local rows of someone who lost access to a group or linked room.
 *
 * Those rows only hold per-user state (read cursor, mute) and grant nothing,
 * but they would otherwise outlive the membership for good: a room removed
 * through nexus-sharing, or a trip share revoked, never passes through
 * RoomsService.removeMember. A later re-invite starts from a fresh row.
 *
 * Its own queue rather than a second handler on the hub's: the hub knows
 * nothing about chat, and each consumer acks for itself.
 */
@Injectable()
export class ChatRevocationsConsumer implements OnModuleInit {
  private readonly logger = new Logger(ChatRevocationsConsumer.name);

  constructor(
    private readonly consumers: MessageConsumers,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.consumers.register<ShareRevoked>({
      purpose: "chat-revocations",
      bindings: [{ exchange: EVENTS_EXCHANGE, routingKey: SHARE_REVOKED }],
      validate: toShareRevoked,
      handle: async ({ data }) => {
        const removed = await this.dropMemberships(data);
        if (removed > 0) {
          this.logger.log(
            `${data.resourceType}:${data.resourceId} revoked for ${data.userId}, removed ${removed} room membership(s)`,
          );
        }
      },
    });
  }

  /** Idempotent: a redelivery finds nothing left to delete. DMs are never touched. */
  async dropMemberships(revoked: ShareRevoked): Promise<number> {
    const room =
      revoked.resourceType === "room"
        ? { id: revoked.resourceId, kind: "GROUP" as const }
        : {
            kind: "LINKED" as const,
            sourceType: revoked.resourceType,
            sourceId: revoked.resourceId,
          };
    const { count } = await this.prisma.roomMember.deleteMany({
      where: { userId: revoked.userId, room },
    });
    return count;
  }
}
