import type { Topic } from "./events";

/** How long a positive answer is trusted before it is asked again. */
export const AUTHZ_CACHE_MS = 60_000;

interface Entry<T> {
  value: T;
  at: number;
}

/**
 * Positive access answers per (topic, user), trusted for AUTHZ_CACHE_MS.
 *
 * Only grants go in: letting someone in a minute late is a nuisance, letting
 * someone linger a minute after losing access is a leak. Every cache is
 * attached to the TopicAuthorizer, so one invalidation (a roster change made
 * here, or nexus-sharing's share-revoked event) clears it everywhere.
 */
export class AccessCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  get(topic: Topic, userId: string, now: number = Date.now()): T | undefined {
    const hit = this.entries.get(key(topic, userId));
    if (!hit) return undefined;
    if (now - hit.at >= AUTHZ_CACHE_MS) {
      this.entries.delete(key(topic, userId));
      return undefined;
    }
    return hit.value;
  }

  set(topic: Topic, userId: string, value: T, now: number = Date.now()): void {
    this.entries.set(key(topic, userId), { value, at: now });
  }

  /** Forget one user's answer on a topic, or everyone's. */
  invalidate(topic: Topic, userId?: string): void {
    if (userId) {
      this.entries.delete(key(topic, userId));
      return;
    }
    for (const k of this.entries.keys()) {
      if (k.startsWith(`${topic} `)) this.entries.delete(k);
    }
  }

  /** Forget every answer for one user: their memberships changed. */
  invalidateUser(userId: string): void {
    for (const k of this.entries.keys()) {
      if (k.endsWith(` ${userId}`)) this.entries.delete(k);
    }
  }

  /** Drops expired entries. */
  prune(now: number = Date.now()): void {
    for (const [k, entry] of this.entries) {
      if (now - entry.at >= AUTHZ_CACHE_MS) this.entries.delete(k);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

function key(topic: Topic, userId: string): string {
  return `${topic} ${userId}`;
}
