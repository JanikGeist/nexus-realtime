import type { PresenceMember } from "./presence.registry";

/**
 * A topic is `<resourceType>:<resourceId>` — `room:<uuid>`, `trip:<uuid>`.
 *
 * The resourceType half is what decides who may subscribe (see
 * TopicAuthorizer), so it is not decoration: a topic whose type nothing claims
 * is unsubscribable by anyone.
 */
export type Topic = string;

export function parseTopic(
  topic: Topic,
): { resourceType: string; resourceId: string } | null {
  const at = topic.indexOf(":");
  if (at <= 0) return null;
  const resourceType = topic.slice(0, at);
  const resourceId = topic.slice(at + 1);
  if (!resourceType || !resourceId) return null;
  return { resourceType, resourceId };
}

export function makeTopic(resourceType: string, resourceId: string): Topic {
  return `${resourceType}:${resourceId}`;
}

/**
 * Anything that can change under a subscriber's feet.
 *
 * Payloads carry ids and the actor, never the changed rows. Subscribers
 * re-fetch, which keeps whatever per-viewer shaping the read endpoints already
 * do correct without serialising a different body per subscriber. The
 * exceptions are events with no row to go and read: presence, and read
 * receipts, where a fetch per receipt would cost more than the receipt.
 *
 * `actorUserId` is null for events nobody triggered (a presence sweep).
 */
export interface RealtimeEvent {
  type: string;
  actorUserId: string | null;
  [key: string]: unknown;
}

export interface PresenceEvent extends RealtimeEvent {
  type: "presence";
  actorUserId: null;
  members: PresenceMember[];
}

/** An event as it leaves the hub, stamped with its place in the global order. */
export interface DeliveredEvent {
  /** Monotonic across every topic — what Last-Event-ID carries. */
  id: number;
  topic: Topic;
  event: RealtimeEvent;
  at: number;
}
