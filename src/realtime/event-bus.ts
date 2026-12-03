import { Injectable, Logger } from "@nestjs/common";
import { EventEmitter } from "node:events";
import type { RealtimeEvent, Topic } from "./events";

export type EventListener = (event: RealtimeEvent) => void;

/**
 * Fan-out for one topic.
 *
 * An interface rather than a bare class because this is the seam a Redis
 * implementation slots into when nexus-realtime outgrows one replica — presence
 * and subscriptions are already per-process, and this is the piece that has to
 * cross the process boundary first.
 */
export abstract class EventBus {
  abstract emit(topic: Topic, event: RealtimeEvent): void;
  abstract subscribe(topic: Topic, listener: EventListener): () => void;
  abstract subscriberCount(topic: Topic): number;
}

/**
 * In-process pub/sub, one channel per topic.
 *
 * Emitting is fire-and-forget by contract: every call site sits after the write
 * that produced the event, so a throwing subscriber must never turn a completed
 * mutation into a 500. `emit` therefore swallows and logs.
 */
@Injectable()
export class InMemoryEventBus extends EventBus {
  private readonly logger = new Logger(InMemoryEventBus.name);
  private readonly emitter = new EventEmitter();

  constructor() {
    super();
    // One listener per open connection per topic; the default cap of 10 is a
    // leak warning for a channel that is meant to have many (a busy room has a
    // listener per viewer). A leak is caught by subscriberCount() instead:
    // RealtimeService tests assert it returns to 0 after aborted subscribes.
    this.emitter.setMaxListeners(0);
  }

  emit(topic: Topic, event: RealtimeEvent): void {
    try {
      this.emitter.emit(channel(topic), event);
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to publish ${event.type} on ${topic}: ${String(err)}`,
      );
    }
  }

  /** Returns the unsubscribe function — callers must invoke it on disconnect. */
  subscribe(topic: Topic, listener: EventListener): () => void {
    const name = channel(topic);
    this.emitter.on(name, listener);
    return () => {
      this.emitter.off(name, listener);
    };
  }

  subscriberCount(topic: Topic): number {
    return this.emitter.listenerCount(channel(topic));
  }
}

function channel(topic: Topic): string {
  return `topic:${topic}`;
}
