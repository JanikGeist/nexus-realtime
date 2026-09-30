import { Module } from "@nestjs/common";
import { ConnectionRegistry } from "./connection.registry";
import { EventBus, InMemoryEventBus } from "./event-bus";
import { PresenceRegistry } from "./presence.registry";
import { RealtimeController } from "./realtime.controller";
import { RealtimeService } from "./realtime.service";
import { ReplayBuffer } from "./replay.buffer";
import { ShareRevocationsConsumer } from "./share-revocations.consumer";
import { TopicAuthorizer } from "./topic-authorizer";
import { InternalPublishController } from "../internal/internal-publish.controller";

/**
 * The hub. Knows nothing about rooms, trips, or any other tenant — resource
 * types reach it only through TopicAuthorizer.register, which is what lets a
 * tenant module be added without this one changing.
 *
 * EventBus is bound to the in-memory implementation here, and that binding is
 * the single line a Redis-backed deployment would change.
 */
@Module({
  controllers: [RealtimeController, InternalPublishController],
  providers: [
    ConnectionRegistry,
    PresenceRegistry,
    ReplayBuffer,
    TopicAuthorizer,
    RealtimeService,
    ShareRevocationsConsumer,
    { provide: EventBus, useClass: InMemoryEventBus },
  ],
  exports: [RealtimeService, TopicAuthorizer, PresenceRegistry],
})
export class RealtimeModule {}
