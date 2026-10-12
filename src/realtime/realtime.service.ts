import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConnectionRegistry, type Connection } from "./connection.registry";
import { EventBus } from "./event-bus";
import { makeTopic, type RealtimeEvent, type Topic } from "./events";
import {
  PresenceRegistry,
  type PresenceView,
  type TouchResult,
} from "./presence.registry";
import { ReplayBuffer } from "./replay.buffer";
import { TopicAuthorizer } from "./topic-authorizer";

/** How often stale presences are reaped. A third of the TTL. */
const SWEEP_INTERVAL_MS = 15_000;

/** Topics one stream may hold (TKT-128); each costs a listener and a presence. */
export const MAX_TOPICS_PER_STREAM = 200;

/**
 * The one place a publish becomes a delivery.
 *
 * Everything an event has to pass through lives here in a fixed order: it is
 * recorded in the replay buffer first so it gets its global id, and only then
 * put on the bus. Publishing straight to the bus would hand subscribers an
 * event a reconnecting client could never ask for again.
 */
@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly connections: ConnectionRegistry,
    private readonly presence: PresenceRegistry,
    private readonly bus: EventBus,
    private readonly replay: ReplayBuffer,
    private readonly authorizer: TopicAuthorizer,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    // Nothing here should keep the process (or a Jest worker) alive.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Before Nest closes the HTTP server, which waits for every open response.
    this.connections.closeAll();
  }

  /** Publishes an event to a topic. Fire-and-forget, by contract. */
  publish(topic: Topic, event: RealtimeEvent): void {
    const delivered = this.replay.record(topic, event);
    this.bus.emit(topic, { ...event, __id: delivered.id });
  }

  /** Convenience for tenants that think in resource type and id. */
  publishTo(
    resourceType: string,
    resourceId: string,
    event: RealtimeEvent,
  ): void {
    this.publish(makeTopic(resourceType, resourceId), event);
  }

  /**
   * Subscribes a connection to a topic, if its owner is allowed there.
   *
   * The bus listener is attached before the presence join, so this connection is
   * among the recipients of the presence snapshot its own arrival produces.
   */
  async subscribe(connection: Connection, topic: Topic): Promise<boolean> {
    if (connection.subscriptions.has(topic)) return true;
    if (connection.subscriptions.size >= MAX_TOPICS_PER_STREAM) return false;

    const allowed = await this.authorizer.mayRead(topic, connection.userId);
    if (!allowed) return false;
    // Everything may have moved while the check was out. A stream that closed
    // meanwhile was already torn down, so a listener and presence attached now
    // would never be removed; a parallel call may have subscribed this topic
    // or filled the stream.
    if (connection.isClosed()) return false;
    if (connection.subscriptions.has(topic)) return true;
    if (connection.subscriptions.size >= MAX_TOPICS_PER_STREAM) return false;

    const unsubscribe = this.bus.subscribe(topic, (event) => {
      const { __id, ...rest } = event as RealtimeEvent & { __id?: number };
      // The real topic last: clients route frames by it, so a `topic` field a
      // publisher put in its payload must not move the event to another one.
      connection.write(__id ?? 0, event.type, { ...rest, topic });
    });
    connection.subscriptions.set(topic, unsubscribe);

    this.presence.join(
      topic,
      connection.id,
      connection.userId,
      connection.username,
    );
    this.broadcastPresence(topic);
    return true;
  }

  unsubscribe(connection: Connection, topic: Topic): void {
    const unsubscribeFn = connection.subscriptions.get(topic);
    if (!unsubscribeFn) return;
    unsubscribeFn();
    connection.subscriptions.delete(topic);
    if (this.presence.leave(topic, connection.id))
      this.broadcastPresence(topic);
  }

  /** Tears a whole connection down and re-broadcasts every roster it was in. */
  disconnect(connectionId: string): void {
    const topics = this.connections.remove(connectionId);
    for (const topic of topics) {
      if (this.presence.leave(topic, connectionId))
        this.broadcastPresence(topic);
    }
  }

  /** "unknown" tells the caller to make the client reconnect its stream. */
  touch(
    topic: Topic,
    connectionId: string,
    userId: string,
    view?: PresenceView,
  ): TouchResult {
    const result = this.presence.touch(topic, connectionId, userId, view);
    if (result === "changed") this.broadcastPresence(topic);
    return result;
  }

  broadcastPresence(topic: Topic): void {
    this.publish(topic, {
      type: "presence",
      actorUserId: null,
      members: this.presence.snapshot(topic),
    });
  }

  /**
   * Re-checks that every subscriber still belongs where they are subscribed.
   *
   * A stream can outlive a revoked membership by hours, so this runs on the open
   * connection's own slow timer rather than on the heartbeat — which would put a
   * membership round-trip on a 20-second-per-viewer loop, to re-answer a question
   * whose answer changes approximately never.
   */
  async reauthorize(connection: Connection): Promise<void> {
    for (const topic of [...connection.subscriptions.keys()]) {
      const allowed = await this.authorizer.mayRead(topic, connection.userId);
      if (allowed) continue;

      this.logger.log(
        `Dropping ${connection.userId} from ${topic} — access ended`,
      );
      connection.write(0, "revoked", { topic });
      this.unsubscribe(connection, topic);
    }
  }

  /**
   * Re-checks every open stream of one user right away, instead of waiting for
   * the slow timer. Called when a membership authority reports that this user
   * lost access somewhere; the cached answers are dropped first, so the check
   * really asks again. Returns how many subscriptions were dropped.
   */
  async reauthorizeUser(userId: string): Promise<number> {
    this.authorizer.invalidateUser(userId);
    let dropped = 0;
    for (const connection of this.connections.forUser(userId)) {
      const before = connection.subscriptions.size;
      await this.reauthorize(connection);
      dropped += before - connection.subscriptions.size;
    }
    return dropped;
  }

  /** Is this user watching this topic right now, on any tab? */
  isPresent(topic: Topic, userId: string): boolean {
    return this.presence.hasUser(topic, userId);
  }

  sweep(now: number = Date.now()): void {
    for (const topic of this.presence.sweep(now)) this.broadcastPresence(topic);
    this.replay.prune(now);
    this.authorizer.prune(now);
  }
}
