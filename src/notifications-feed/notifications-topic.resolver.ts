import { Injectable, OnModuleInit } from "@nestjs/common";
import {
  TopicAuthorizer,
  type TopicResolver,
} from "../realtime/topic-authorizer";

/** nexus-notifications publishes a user's inbox events on `notifications:<their sub>`. */
export const NOTIFICATIONS_TOPIC_TYPE = "notifications";

/**
 * Teaches the hub what a `notifications:` topic is: the live feed of one
 * user's notification inbox (the bell). Nobody but that user may read it, so
 * the resource id must be the subscriber's own sub.
 */
@Injectable()
export class NotificationsTopicResolver implements TopicResolver, OnModuleInit {
  constructor(private readonly authorizer: TopicAuthorizer) {}

  onModuleInit(): void {
    this.authorizer.register(NOTIFICATIONS_TOPIC_TYPE, this);
  }

  async mayRead(resourceId: string, userId: string): Promise<boolean> {
    return resourceId === userId;
  }
}
