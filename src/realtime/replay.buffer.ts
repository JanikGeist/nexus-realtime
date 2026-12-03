import { Injectable } from "@nestjs/common";
import type { DeliveredEvent, RealtimeEvent, Topic } from "./events";

/** Events kept per topic. Beyond this the oldest is dropped. */
export const REPLAY_DEPTH = 200;

/** How long an event stays replayable, regardless of depth. */
export const REPLAY_TTL_MS = 300_000;

/**
 * A short, bounded memory of what was just published, so a client that drops its
 * connection for a few seconds does not lose the events it missed.
 *
 * Deliberately not durable and deliberately small. This closes the gap of a
 * tunnel, a sleeping laptop, or a reconnect — not the gap of a deploy. Filling
 * in across a restart is the tenant's job through its own REST history (chat
 * pages messages by `seq`), because that is the only place the answer is
 * actually complete.
 *
 * The id is global rather than per-topic so one Last-Event-ID covers every
 * topic a connection is subscribed to.
 */
@Injectable()
export class ReplayBuffer {
  /**
   * Ids start at the boot time in microseconds, not at 1, so they keep growing
   * across restarts: a cursor from the previous process is then recognisably
   * older than anything this one holds (see `since`), instead of colliding with
   * a fresh id and passing for "nothing missed". Still far below 2^53.
   */
  private nextId = Date.now() * 1000;
  /** The first id this process hands out; a cursor below it is from before. */
  private readonly firstId = this.nextId;
  private readonly byTopic = new Map<Topic, DeliveredEvent[]>();
  /**
   * Per topic, the highest id that has been dropped.
   *
   * Tracked explicitly because ids are global: a topic's entries are not
   * contiguous, so "my oldest entry is id 7" says nothing about whether ids 2
   * through 6 belonged to this topic and were lost, or never existed here at
   * all. Only an actual eviction can answer that.
   */
  private readonly evictedThrough = new Map<Topic, number>();

  /** Stamps an event with its global id and records it. */
  record(
    topic: Topic,
    event: RealtimeEvent,
    now: number = Date.now(),
  ): DeliveredEvent {
    const delivered: DeliveredEvent = {
      id: this.nextId++,
      topic,
      event,
      at: now,
    };

    const entries = this.byTopic.get(topic) ?? [];
    entries.push(delivered);
    if (entries.length > REPLAY_DEPTH) {
      const dropped = entries.splice(0, entries.length - REPLAY_DEPTH);
      this.noteEvicted(topic, dropped);
    }
    this.byTopic.set(topic, entries);

    return delivered;
  }

  /**
   * Everything published on these topics after `afterId`, oldest first.
   *
   * Returns null when the gap cannot be honestly filled — the requested id is
   * older than anything still buffered, so replaying what is left would hand
   * the client a transcript with a silent hole in it. The caller's move is to
   * tell the client to re-fetch instead. A cursor from before this process
   * started (a deploy or crash in between) is such a gap: everything published
   * meanwhile is gone with the old process.
   */
  since(
    afterId: number,
    topics: Topic[],
    now: number = Date.now(),
  ): DeliveredEvent[] | null {
    if (afterId > 0 && afterId < this.firstId) return null;

    const out: DeliveredEvent[] = [];

    for (const topic of topics) {
      // Something this topic held after the client's cursor is already gone.
      if ((this.evictedThrough.get(topic) ?? 0) > afterId) return null;

      const entries = this.byTopic.get(topic);
      if (!entries || entries.length === 0) continue;

      for (const entry of entries) {
        if (entry.id > afterId && now - entry.at <= REPLAY_TTL_MS)
          out.push(entry);
      }
    }

    return out.sort((a, b) => a.id - b.id);
  }

  /** Drops entries past their TTL. Driven by RealtimeService's sweep. */
  prune(now: number = Date.now()): void {
    for (const [topic, entries] of this.byTopic) {
      const kept = entries.filter((e) => now - e.at <= REPLAY_TTL_MS);
      if (kept.length === entries.length) continue;

      this.noteEvicted(
        topic,
        entries.filter((e) => now - e.at > REPLAY_TTL_MS),
      );
      if (kept.length === 0) this.byTopic.delete(topic);
      else this.byTopic.set(topic, kept);
    }
  }

  private noteEvicted(topic: Topic, dropped: DeliveredEvent[]): void {
    const highest = dropped[dropped.length - 1];
    if (!highest) return;
    const current = this.evictedThrough.get(topic) ?? 0;
    if (highest.id > current) this.evictedThrough.set(topic, highest.id);
  }

  /** Test/diagnostic helper. */
  size(topic: Topic): number {
    return this.byTopic.get(topic)?.length ?? 0;
  }
}
