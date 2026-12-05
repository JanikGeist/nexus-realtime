import { HttpException, Injectable, Logger } from "@nestjs/common";
import { ServiceTokenClient } from "@nexusofconstructs/authz";

const SHARING_URL = process.env["SHARING_URL"] ?? "http://nexus-sharing:3000";
const REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env["SHARING_TIMEOUT_MS"] ?? "5000",
  10,
);

/** One member of a resource, as nexus-sharing projects them. */
export interface ShareMember {
  id: string;
  granteeUserId: string;
  granteeUsername: string;
  permWrite: boolean;
  permGrant: boolean;
}

export interface MembershipCheck {
  member: boolean;
  owner: boolean;
  permWrite: boolean;
  permGrant: boolean;
}

/** One resource a user holds access to, with what that access allows. */
export interface GrantedResource {
  resourceType: string;
  resourceId: string;
  permWrite: boolean;
  permGrant: boolean;
}

/** One resource's member count and first few members, from the batch roster. */
export interface ResourceRoster {
  resourceType: string;
  resourceId: string;
  /** Active shares; the owner, who holds none, is not counted. */
  memberCount: number;
  members: ShareMember[];
}

const NOT_A_MEMBER: MembershipCheck = {
  member: false,
  owner: false,
  permWrite: false,
  permGrant: false,
};

/**
 * Membership for group and linked rooms, read from nexus-sharing.
 *
 * Nothing is mirrored locally on purpose. A room backed by a trip is a room
 * whose roster IS the trip's roster, so removing someone from the trip removes
 * them from the chat with no sync step, no code in the owning service, and no
 * window in which the two disagree.
 */
@Injectable()
export class SharingClient {
  private readonly logger = new Logger(SharingClient.name);

  constructor(private readonly tokens: ServiceTokenClient) {}

  /**
   * Whether one user may act on one resource.
   *
   * Fails closed. A membership service that is unreachable must not turn into
   * an open door, so an error here reads as "not a member" rather than
   * propagating — the caller is an authorization check, and its safe answer is
   * no.
   */
  async check(
    resourceType: string,
    resourceId: string,
    userId: string,
  ): Promise<MembershipCheck> {
    const query = new URLSearchParams({ resourceType, resourceId, userId });
    try {
      return await this.get<MembershipCheck>(`/internal/shares/check?${query}`);
    } catch (err: unknown) {
      this.logger.warn(
        `Membership check failed for ${resourceType}:${resourceId}: ${String(err)}`,
      );
      return NOT_A_MEMBER;
    }
  }

  /**
   * Everyone on a resource. Unlike `check` this throws: it backs a roster the
   * user explicitly asked for, and an empty list would be a lie rather than a
   * safe default.
   */
  async members(
    resourceType: string,
    resourceId: string,
  ): Promise<ShareMember[]> {
    const query = new URLSearchParams({ resourceType, resourceId });
    return this.get<ShareMember[]>(`/internal/shares?${query}`);
  }

  /**
   * Member counts and the first few members of many resources, in one call.
   * Throws like `members`; the caller decides how a list degrades.
   */
  async rosters(
    resources: { resourceType: string; resourceId: string }[],
    firstMembers: number,
  ): Promise<ResourceRoster[]> {
    if (resources.length === 0) return [];
    const res = await fetch(`${SHARING_URL}/internal/shares/rosters`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(await this.tokens.authHeader("nexus-sharing")),
      },
      body: JSON.stringify({ resources, firstMembers }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) await this.fail(res);
    return ((await res.json()) as { items: ResourceRoster[] }).items;
  }

  /**
   * Every resource this user holds a share on, optionally narrowed to one type.
   *
   * Fails soft like `check` does — a room list missing its group rooms is a
   * degraded page, while a thrown error is a blank one, and nexus-sharing being
   * briefly unreachable should not take chat down with it.
   */
  async grantedTo(
    userId: string,
    resourceType?: string,
  ): Promise<GrantedResource[]> {
    const query = new URLSearchParams({ userId });
    if (resourceType) query.set("resourceType", resourceType);
    try {
      return await this.get<GrantedResource[]>(
        `/internal/shares/granted?${query}`,
      );
    } catch (err: unknown) {
      this.logger.warn(`Granted listing failed for ${userId}: ${String(err)}`);
      return [];
    }
  }

  /**
   * Grants access on a resource this service owns the authorization rules for.
   *
   * `ownerUserId` is passed explicitly because nexus-sharing cannot know who
   * opened a chat room. Throws rather than failing soft: an invite that
   * silently does nothing is worse than one that reports it failed.
   */
  async grant(input: {
    resourceType: string;
    resourceId: string;
    ownerUserId: string;
    granteeUsername?: string;
    granteeUserId?: string;
    write?: boolean;
    grant?: boolean;
  }): Promise<void> {
    await this.send("POST", "/internal/shares", input);
  }

  /**
   * Changes an existing member's flags. Separate from `grant`, which refuses a
   * member who is already there: re-granting used to overwrite whatever the
   * share said, and that let any inviter rewrite another member's rights.
   */
  async updateGrant(input: {
    resourceType: string;
    resourceId: string;
    granteeUserId: string;
    write?: boolean;
    grant?: boolean;
  }): Promise<void> {
    await this.send("PATCH", "/internal/shares", input);
  }

  async revoke(
    resourceType: string,
    resourceId: string,
    granteeUserId: string,
  ): Promise<void> {
    await this.send("DELETE", "/internal/shares", {
      resourceType,
      resourceId,
      granteeUserId,
    });
  }

  /**
   * Declares this service the owner of a room it opened.
   *
   * nexus-sharing records grantees, and an owner is not a grantee, so it needs
   * telling. Only for GROUP rooms: a LINKED room's authority is its source
   * resource, which the service owning that resource registers. Registering
   * the room as well would put two writers on one fact.
   */
  async setResourceOwner(
    resourceType: string,
    resourceId: string,
    ownerUserId: string,
  ): Promise<void> {
    // This service names the owner of its own room, with its own token; nexus-sharing
    // accepts that only for resource type room (mayDeclareOwner).
    await this.send("PUT", "/internal/resources/owner", {
      resourceType,
      resourceId,
      ownerUserId,
    });
  }

  private async send(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body: unknown,
  ): Promise<void> {
    const res = await fetch(`${SHARING_URL}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(await this.tokens.authHeader("nexus-sharing")),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) await this.fail(res);
  }

  /**
   * Turns nexus-sharing's answer into this service's.
   *
   * A 4xx here is about the request the caller made - an unknown username, a
   * resource type that is not shareable - so it is passed through with its
   * status and message. Reporting "internal server error" for a typo'd name
   * would blame the server for the user's typo, and leave the UI nothing
   * useful to show.
   */
  private async fail(res: Response): Promise<never> {
    const text = await res.text().catch(() => "");
    if (res.status >= 400 && res.status < 500) {
      // Thrown as a plain message, so it becomes this service's own
      // Problem Details `detail` on the way out.
      throw new HttpException(
        sharingMessage(text) ?? "Request rejected by nexus-sharing",
        res.status,
      );
    }
    throw new Error(
      `nexus-sharing responded ${res.status}: ${text.slice(0, 200)}`,
    );
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${SHARING_URL}${path}`, {
      headers: { ...(await this.tokens.authHeader("nexus-sharing")) },
      // Bound the call so a slow or stuck nexus-sharing cannot stall a message
      // send behind it.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) await this.fail(res);

    return (await res.json()) as T;
  }
}

/**
 * The human-readable reason in a nexus-sharing error body: Problem Details
 * `detail`, or the `message` (string or list) of an older nexus-sharing.
 */
function sharingMessage(text: string): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object") return undefined;
  const { detail, message } = body as { detail?: unknown; message?: unknown };
  if (typeof detail === "string" && detail) return detail;
  if (typeof message === "string" && message) return message;
  if (Array.isArray(message)) {
    const joined = message.filter((m) => typeof m === "string").join(", ");
    return joined || undefined;
  }
  return undefined;
}
