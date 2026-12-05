import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import {
  EVENTS_EXCHANGE,
  MessageConsumers,
  PoisonMessageError,
} from "@nexusofconstructs/messaging";
import { RealtimeService } from "./realtime.service";

/** Published by nexus-sharing when a grantee loses access to a resource. */
export const SHARE_REVOKED = "sharing.share.revoked";

export interface ShareRevoked {
  shareId: string;
  resourceType: string;
  resourceId: string;
  ownerUserId: string;
  userId: string;
}

/**
 * Makes a revoked membership take effect on open streams within seconds.
 *
 * It re-checks all of the user's subscriptions rather than just
 * `<resourceType>:<resourceId>`: access can follow a resource indirectly (a
 * chat room linked to a trip is readable because of the trip share), and the
 * topic authorizer already knows how to resolve that. The 5-minute re-check
 * stays as the safety net for anything that isn't announced.
 */
@Injectable()
export class ShareRevocationsConsumer implements OnModuleInit {
  private readonly logger = new Logger(ShareRevocationsConsumer.name);

  constructor(
    private readonly consumers: MessageConsumers,
    private readonly realtime: RealtimeService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.consumers.register<ShareRevoked>({
      purpose: "sharing-grants",
      bindings: [{ exchange: EVENTS_EXCHANGE, routingKey: SHARE_REVOKED }],
      validate: toShareRevoked,
      // Only open streams change here, nothing in the database: the
      // message's transaction just records it as handled.
      handle: async ({ data }) => {
        const dropped = await this.realtime.reauthorizeUser(data.userId);
        if (dropped > 0) {
          this.logger.log(
            `${data.resourceType}:${data.resourceId} revoked for ${data.userId}, dropped ${dropped} subscription(s)`,
          );
        }
      },
    });
  }
}

export function toShareRevoked(data: unknown): ShareRevoked {
  const d = (data ?? {}) as Record<string, unknown>;
  const fields = [
    "shareId",
    "resourceType",
    "resourceId",
    "ownerUserId",
    "userId",
  ] as const;
  const missing = fields.filter((f) => typeof d[f] !== "string" || d[f] === "");
  if (missing.length > 0) {
    throw new PoisonMessageError(`missing ${missing.join(", ")}`);
  }
  return Object.fromEntries(
    fields.map((f) => [f, d[f]]),
  ) as unknown as ShareRevoked;
}
