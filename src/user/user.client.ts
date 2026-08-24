import { Injectable, Logger } from "@nestjs/common";
import * as jwt from "jsonwebtoken";

const USER_URL = process.env["USER_URL"] ?? "http://nexus-user";
const INTERNAL_JWT_SECRET = process.env["INTERNAL_JWT_SECRET"] ?? "";
const INTERNAL_JWT_ISSUER =
  process.env["INTERNAL_JWT_ISSUER"] ?? "http://auth.localhost";
const REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env["USER_TIMEOUT_MS"] ?? "5000",
  10,
);

interface InternalUser {
  id: string;
  email: string;
  username: string;
}

/**
 * Resolves a Keycloak sub to a display name via nexus-user's internal,
 * DelegationGuard-protected lookup.
 *
 * Needed only where a name cannot come from nexus-sharing. A group or linked
 * room's members are there because of a Share, which already carries the
 * grantee's username; a DM's pair is held locally and carries nothing but ids,
 * and a room's creator holds no share of their own. Both have to be asked for
 * here.
 *
 * Answers are cached for the process's lifetime: a display name changes about
 * as often as a person renames themselves, and a roster render would otherwise
 * be one round trip per member.
 */
@Injectable()
export class UserClient {
  private readonly logger = new Logger(UserClient.name);
  private readonly cache = new Map<string, string | null>();

  /** Several subs at once, in one pass, deduplicated and cached. */
  async findUsernames(subs: string[]): Promise<Map<string, string | null>> {
    const unique = [...new Set(subs)];
    const resolved = await Promise.all(
      unique.map(async (sub) => [sub, await this.findUsername(sub)] as const),
    );
    return new Map(resolved);
  }

  /** Returns null rather than throwing: a missing name must not fail a roster. */
  async findUsername(sub: string): Promise<string | null> {
    const hit = this.cache.get(sub);
    if (hit !== undefined) return hit;

    try {
      const res = await fetch(`${USER_URL}/internal/users/${sub}`, {
        headers: { authorization: `Bearer ${this.mintDelegationToken()}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`nexus-user responded ${res.status} for sub ${sub}`);
        return null;
      }
      const username = ((await res.json()) as InternalUser).username ?? null;
      this.cache.set(sub, username);
      return username;
    } catch (err: unknown) {
      this.logger.warn(`Failed to resolve username for ${sub}: ${String(err)}`);
      return null;
    }
  }

  private mintDelegationToken(): string {
    return jwt.sign({ caller: "nexus-realtime" }, INTERNAL_JWT_SECRET, {
      algorithm: "HS256",
      issuer: INTERNAL_JWT_ISSUER,
      expiresIn: 60,
    });
  }
}
