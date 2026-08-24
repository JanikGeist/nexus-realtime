import { Injectable, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import {
  TopicAuthorizer,
  type TopicResolver,
} from "../realtime/topic-authorizer";
import { RoomMembershipService } from "./room-membership.service";
import { ROOM_TOPIC_TYPE } from "./room-topic";

/**
 * Teaches the hub what a `room:` topic is.
 *
 * This is the whole coupling between chat and the hub: chat registers who may
 * read its topics, and the hub never learns anything else about rooms. A second
 * tenant registers its own resource type the same way, without either module
 * knowing the other exists.
 */
@Injectable()
export class RoomTopicResolver implements TopicResolver, OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly membership: RoomMembershipService,
    private readonly authorizer: TopicAuthorizer,
  ) {}

  onModuleInit(): void {
    this.authorizer.register(ROOM_TOPIC_TYPE, this);
  }

  async mayRead(roomId: string, userId: string): Promise<boolean> {
    const room = await this.prisma.room.findUnique({ where: { id: roomId } });
    if (!room) return false;
    const access = await this.membership.access(room, userId);
    return access.member;
  }
}
