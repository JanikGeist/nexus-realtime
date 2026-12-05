import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import {
  EVENTS_EXCHANGE,
  MessageConsumers,
} from "@nexusofconstructs/messaging";
import type { Prisma } from "@prisma/client";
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

  constructor(private readonly consumers: MessageConsumers) {}

  async onModuleInit(): Promise<void> {
    await this.consumers.register<ShareRevoked, Prisma.TransactionClient>({
      purpose: "chat-revocations",
      bindings: [{ exchange: EVENTS_EXCHANGE, routingKey: SHARE_REVOKED }],
      validate: toShareRevoked,
      handle: async ({ data, tx }) => {
        const removed = await this.dropMemberships(tx, data);
        if (removed > 0) {
          this.logger.log(
            `${data.resourceType}:${data.resourceId} revoked for ${data.userId}, removed ${removed} room membership(s)`,
          );
        }
      },
    });
  }

  /** Runs in the message's transaction. DMs are never touched. */
  async dropMemberships(
    tx: Prisma.TransactionClient,
    revoked: ShareRevoked,
  ): Promise<number> {
    const room =
      revoked.resourceType === "room"
        ? { id: revoked.resourceId, kind: "GROUP" as const }
        : {
            kind: "LINKED" as const,
            sourceType: revoked.resourceType,
            sourceId: revoked.resourceId,
          };
    const { count } = await tx.roomMember.deleteMany({
      where: { userId: revoked.userId, room },
    });
    return count;
  }
}
