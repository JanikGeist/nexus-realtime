import { Module } from "@nestjs/common";
import { RealtimeModule } from "../realtime/realtime.module";
import { SharingModule } from "../sharing/sharing.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { UserModule } from "../user/user.module";
import { ChatController } from "./chat.controller";
import { RoomsService } from "./rooms.service";
import { MessagesService } from "./messages.service";
import { RoomMembershipService } from "./room-membership.service";
import { RoomTopicResolver } from "./room-topic.resolver";
import { InternalRoomsController } from "../internal/internal-rooms.controller";

/**
 * Chat: the hub's first tenant, and a plain consumer of it. It publishes
 * through RealtimeService and claims the `room` topic type through
 * RoomTopicResolver — nothing in RealtimeModule knows this module exists.
 */
import { UserCleanupConsumer } from "./user-cleanup.consumer";
import { ChatRevocationsConsumer } from "./chat-revocations.consumer";
@Module({
  imports: [RealtimeModule, SharingModule, NotificationsModule, UserModule],
  controllers: [ChatController, InternalRoomsController],
  providers: [
    RoomsService,
    MessagesService,
    RoomMembershipService,
    RoomTopicResolver,
    UserCleanupConsumer,
    ChatRevocationsConsumer,
  ],
  exports: [RoomsService],
})
export class ChatModule {}
