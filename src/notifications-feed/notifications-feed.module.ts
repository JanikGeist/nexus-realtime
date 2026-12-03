import { Module } from "@nestjs/common";
import { RealtimeModule } from "../realtime/realtime.module";
import { NotificationsTopicResolver } from "./notifications-topic.resolver";

/** The notification bell tenant: only registers who may read its topic; nexus-notifications publishes. */
@Module({
  imports: [RealtimeModule],
  providers: [NotificationsTopicResolver],
})
export class NotificationsFeedModule {}
