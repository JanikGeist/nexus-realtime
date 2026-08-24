import { Injectable } from "@nestjs/common";

/**
 * What a viewer currently has open within a topic.
 *
 * `composing` is `viewing` plus an active draft. It is a distinct kind rather
 * than a boolean flag so a client can render "is typing…" from the presence
 * snapshot it already receives, instead of needing a second channel for it.
 */
export type PresenceView =
  | { kind: "viewing" }
  | { kind: "composing" }
  /** Open, but not the focused tab — enough to be "here", not enough to be reading. */
  | { kind: "away" };

export type TouchResult = "unknown" | "unchanged" | "changed";

/** One person as the rest of the topic sees them. */
export interface PresenceMember {
  userId: string;
  username: string;
  /** Deduplicated across that person's open tabs, most recently active first. */
  views: PresenceView[];
  /** Epoch ms of their earliest still-live connection. */
  since: number;
}

interface Presence {
  userId: string;
  username: string;
  view: PresenceView;
  joinedAt: number;
  lastSeen: number;
}

/**
 * How long a presence survives without a heartbeat. Deliberately longer than
 * twice the client's heartbeat interval, so one dropped beat is not an eviction.
 */
export const PRESENCE_TTL_MS = 45_000;

/**
 * Who is looking at which topic, right now, in this process's memory.
 *
 * Presence is worthless the moment the process holding the connections dies, so
 * there is nothing here worth persisting — clients reconnect and re-announce.
 * This does mean presence is per-replica: nexus-realtime runs a single container
 * (see docker-compose.yml), and scaling it out needs the fan-out moved onto a
 * shared bus before this class can be trusted.
 *
 * Keyed by connection rather than by user, because one person with two tabs open
 * is genuinely looking at two things and closing one must not take their
 * presence away.
 *
 * Pure: no timers and no I/O of its own — RealtimeService drives `sweep`.
 */
@Injectable()
export class PresenceRegistry {
  /** topic -> connectionId -> presence */
  private readonly topics = new Map<string, Map<string, Presence>>();

  join(
    topic: string,
    connectionId: string,
    userId: string,
    username: string,
    now: number = Date.now(),
  ): void {
    let connections = this.topics.get(topic);
    if (!connections) {
      connections = new Map();
      this.topics.set(topic, connections);
    }
    connections.set(connectionId, {
      userId,
      username,
      view: { kind: "viewing" },
      joinedAt: now,
      lastSeen: now,
    });
  }

  /**
   * Marks a presence alive, optionally moving it to a new view.
   *
   * - `unknown` — never seen, already swept, or claimed by a different user;
   *   the caller's cue to make the client reconnect rather than silently
   *   dropping it off the roster.
   * - `unchanged` — a plain heartbeat. Nothing to redraw, which is why this is
   *   distinguished at all: broadcasting every beat would have every client
   *   re-rendering the roster on every other client's timer.
   * - `changed` — the view moved; the topic needs the new snapshot.
   */
  touch(
    topic: string,
    connectionId: string,
    userId: string,
    view?: PresenceView,
    now: number = Date.now(),
  ): TouchResult {
    const presence = this.topics.get(topic)?.get(connectionId);
    if (!presence || presence.userId !== userId) return "unknown";
    presence.lastSeen = now;
    if (!view || view.kind === presence.view.kind) return "unchanged";
    presence.view = view;
    return "changed";
  }

  /** Idempotent: eviction and the connection's own close handler both call this. */
  leave(topic: string, connectionId: string): boolean {
    const connections = this.topics.get(topic);
    if (!connections?.delete(connectionId)) return false;
    if (connections.size === 0) this.topics.delete(topic);
    return true;
  }

  /** Every topic a connection is present in — for tearing one down at once. */
  topicsFor(connectionId: string): string[] {
    const found: string[] = [];
    for (const [topic, connections] of this.topics) {
      if (connections.has(connectionId)) found.push(topic);
    }
    return found;
  }

  /**
   * The topic's roster, one entry per person however many tabs they have open.
   * Views are ordered by that tab's last heartbeat, so the freshest reads first
   * — the one a "what are they doing" label should show.
   */
  snapshot(topic: string): PresenceMember[] {
    const connections = this.topics.get(topic);
    if (!connections) return [];

    const byUser = new Map<string, PresenceMember>();
    for (const presence of [...connections.values()].sort(
      (a, b) => b.lastSeen - a.lastSeen,
    )) {
      const existing = byUser.get(presence.userId);
      if (!existing) {
        byUser.set(presence.userId, {
          userId: presence.userId,
          username: presence.username,
          views: [presence.view],
          since: presence.joinedAt,
        });
        continue;
      }
      existing.since = Math.min(existing.since, presence.joinedAt);
      if (!existing.views.some((v) => v.kind === presence.view.kind)) {
        existing.views.push(presence.view);
      }
    }

    return [...byUser.values()];
  }

  /** Is this user present in this topic on any connection? */
  hasUser(topic: string, userId: string): boolean {
    const connections = this.topics.get(topic);
    if (!connections) return false;
    for (const presence of connections.values()) {
      if (presence.userId === userId) return true;
    }
    return false;
  }

  /**
   * Drops presences that stopped heartbeating. Returns the topics whose roster
   * changed, for the caller to re-broadcast.
   *
   * Unlike the vacations original this does not close anything: a connection
   * here spans many topics, so ending the response is ConnectionRegistry's call,
   * not this one's.
   */
  sweep(now: number = Date.now()): string[] {
    const changed: string[] = [];

    for (const [topic, connections] of this.topics) {
      let removed = false;
      for (const [connectionId, presence] of connections) {
        if (now - presence.lastSeen <= PRESENCE_TTL_MS) continue;
        connections.delete(connectionId);
        removed = true;
      }
      if (removed) changed.push(topic);
      if (connections.size === 0) this.topics.delete(topic);
    }

    return changed;
  }

  /** Test/diagnostic helper — total live presences across all topics. */
  presenceCount(): number {
    let total = 0;
    for (const connections of this.topics.values()) total += connections.size;
    return total;
  }
}
