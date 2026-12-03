import { Injectable, Logger } from "@nestjs/common";
import { AccessCache } from "./access-cache";
import { parseTopic, type Topic } from "./events";

export { AUTHZ_CACHE_MS } from "./access-cache";

/**
 * Whether one user may subscribe to one topic.
 *
 * The hub cannot answer this itself — it does not know what a trip is, or who
 * belongs on one. Each resource type registers the thing that does.
 */
export interface TopicResolver {
  /** True if this user may receive events on this topic. */
  mayRead(resourceId: string, userId: string): Promise<boolean>;
}

/**
 * Routes "may this user subscribe?" to whichever service owns the resource type.
 *
 * Positive answers are cached briefly, negative ones are not: letting someone in
 * a minute late is a nuisance, letting someone linger a minute after losing
 * access is a leak. The open stream re-checks on its own slow timer regardless,
 * so the cache only bounds how often a busy client re-asks the same question.
 */
@Injectable()
export class TopicAuthorizer {
  private readonly logger = new Logger(TopicAuthorizer.name);
  private readonly resolvers = new Map<string, TopicResolver>();
  private readonly cache = new AccessCache<true>();
  /**
   * Other positive-answer caches keyed by topic (chat's per-room access), so a
   * revocation that reaches the hub reaches them too.
   */
  private readonly attached: AccessCache<unknown>[] = [];

  /**
   * Called by each tenant module at startup. Chat registers "room"; types whose
   * membership lives in nexus-sharing register a SharingTopicResolver.
   */
  register(resourceType: string, resolver: TopicResolver): void {
    this.resolvers.set(resourceType, resolver);
  }

  /**
   * Puts another cache under this one's invalidation: whatever forgets an
   * answer here (a roster change, a share-revoked event, expiry) forgets it
   * there too.
   */
  attach(cache: AccessCache<unknown>): void {
    this.attached.push(cache);
  }

  async mayRead(
    topic: Topic,
    userId: string,
    now: number = Date.now(),
  ): Promise<boolean> {
    const parsed = parseTopic(topic);
    if (!parsed) return false;

    const resolver = this.resolvers.get(parsed.resourceType);
    if (!resolver) {
      // An unclaimed resource type is not a permissive default: nobody has said
      // who belongs on it, so nobody does.
      this.logger.warn(
        `No resolver registered for topic type "${parsed.resourceType}"`,
      );
      return false;
    }

    if (this.cache.get(topic, userId, now)) return true;

    let allowed = false;
    try {
      allowed = await resolver.mayRead(parsed.resourceId, userId);
    } catch (err: unknown) {
      // A membership service that is down must not silently open every topic.
      this.logger.warn(`Authorization failed for ${topic}: ${String(err)}`);
      return false;
    }

    if (allowed) this.cache.set(topic, userId, true, now);
    return allowed;
  }

  /** Drops expired entries. Driven by RealtimeService's sweep. */
  prune(now: number = Date.now()): void {
    for (const cache of this.caches()) cache.prune(now);
  }

  /** Forget one cached answer — used when a roster change is known locally. */
  invalidate(topic: Topic, userId?: string): void {
    for (const cache of this.caches()) cache.invalidate(topic, userId);
  }

  /** Forget every cached answer for one user — their memberships changed. */
  invalidateUser(userId: string): void {
    for (const cache of this.caches()) cache.invalidateUser(userId);
  }

  private caches(): AccessCache<unknown>[] {
    return [this.cache, ...this.attached];
  }
}
