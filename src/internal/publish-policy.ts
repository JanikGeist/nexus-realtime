import { ForbiddenException } from "@nestjs/common";
import { parseTopic, type Topic } from "../realtime/events";

/**
 * The topic types each internal caller may publish into.
 *
 * Passing the service-token guard only proves a caller is one of ours. Without
 * this, any of them could push events onto every topic, chat rooms and other
 * users' approval feeds included. A caller gets the types of the resources it
 * owns and nothing else; one that is missing here may not publish at all.
 *
 * Kept in code rather than config: widening it is a security decision that
 * belongs in a reviewed change, not in an env var on the VPS.
 */
const PUBLISH_TYPES = new Map<string, readonly string[]>([
  ["nexus-mcp", ["mcp-approvals"]],
  ["nexus-notifications", ["notifications"]],
]);

export function assertMayPublish(caller: string, topic: Topic): void {
  const resourceType = parseTopic(topic)?.resourceType;
  const allowed = PUBLISH_TYPES.get(caller) ?? [];
  if (!resourceType || !allowed.includes(resourceType)) {
    throw new ForbiddenException(
      `${caller} may not publish to ${resourceType ?? "this"} topics`,
    );
  }
}
