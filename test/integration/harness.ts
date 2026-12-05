import {
  ConflictException,
  NotFoundException,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { OIDC_CONFIG } from "@nexusofconstructs/authz";
import { createTestOidc } from "@nexusofconstructs/authz/testing";
import { AmqpConnection } from "@nexusofconstructs/messaging";
import {
  createTestBroker,
  createTestDatabase,
  type TestBroker,
} from "@nexusofconstructs/testing";
import { AppModule } from "../../src/app.module";
import { configureApp } from "../../src/app.setup";
import { PrismaService } from "../../src/prisma/prisma.service";
import {
  SharingClient,
  type GrantedResource,
  type MembershipCheck,
  type ResourceRoster,
  type ShareMember,
} from "../../src/sharing/sharing.client";
import { UserClient } from "../../src/user/user.client";

/** Owns the rooms. */
export const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
/** Has nothing to do with them. */
export const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** A member of Alice's group room without the right to invite. */
export const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
/** Someone to invite. */
export const DAVE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const USERNAMES: Record<string, string> = {
  [ALICE]: "alice",
  [BOB]: "bob",
  [CAROL]: "carol",
  [DAVE]: "dave",
};

/**
 * nexus-sharing's stand-in, with its rules: an owner is declared, a grant
 * refuses someone already there, and a check for anyone else says no.
 */
export class FakeSharing implements Pick<
  SharingClient,
  | "check"
  | "members"
  | "rosters"
  | "grantedTo"
  | "grant"
  | "updateGrant"
  | "revoke"
  | "setResourceOwner"
> {
  readonly owners = new Map<string, string>();
  readonly shares = new Map<
    string,
    ShareMember & { resourceType: string; resourceId: string }
  >();

  private key(type: string, id: string, userId?: string): string {
    return userId ? `${type}:${id}:${userId}` : `${type}:${id}`;
  }

  check(type: string, id: string, userId: string): Promise<MembershipCheck> {
    if (this.owners.get(this.key(type, id)) === userId) {
      return Promise.resolve({
        member: true,
        owner: true,
        permWrite: true,
        permGrant: true,
      });
    }
    const share = this.shares.get(this.key(type, id, userId));
    return Promise.resolve(
      share
        ? {
            member: true,
            owner: false,
            permWrite: share.permWrite,
            permGrant: share.permGrant,
          }
        : { member: false, owner: false, permWrite: false, permGrant: false },
    );
  }

  members(type: string, id: string): Promise<ShareMember[]> {
    return Promise.resolve(
      [...this.shares.values()]
        .filter((s) => s.resourceType === type && s.resourceId === id)
        .map(({ resourceType: _t, resourceId: _i, ...member }) => member),
    );
  }

  async rosters(
    resources: { resourceType: string; resourceId: string }[],
    firstMembers: number,
  ): Promise<ResourceRoster[]> {
    return Promise.all(
      resources.map(async ({ resourceType, resourceId }) => {
        const members = await this.members(resourceType, resourceId);
        return {
          resourceType,
          resourceId,
          memberCount: members.length,
          members: members.slice(0, firstMembers),
        };
      }),
    );
  }

  grantedTo(userId: string, type?: string): Promise<GrantedResource[]> {
    return Promise.resolve(
      [...this.shares.values()]
        .filter(
          (s) =>
            s.granteeUserId === userId && (!type || s.resourceType === type),
        )
        .map((s) => ({
          resourceType: s.resourceType,
          resourceId: s.resourceId,
          permWrite: s.permWrite,
          permGrant: s.permGrant,
        })),
    );
  }

  grant(input: Parameters<SharingClient["grant"]>[0]): Promise<void> {
    const granteeUserId =
      input.granteeUserId ??
      Object.entries(USERNAMES).find(
        ([, name]) => name === input.granteeUsername,
      )?.[0];
    if (!granteeUserId) {
      return Promise.reject(new NotFoundException("User not found"));
    }
    const key = this.key(input.resourceType, input.resourceId, granteeUserId);
    if (this.shares.has(key)) {
      return Promise.reject(new ConflictException("Already a member"));
    }
    this.shares.set(key, {
      id: key,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      granteeUserId,
      granteeUsername: USERNAMES[granteeUserId] ?? "",
      permWrite: input.write ?? false,
      permGrant: input.grant ?? false,
    });
    return Promise.resolve();
  }

  updateGrant(
    input: Parameters<SharingClient["updateGrant"]>[0],
  ): Promise<void> {
    const share = this.shares.get(
      this.key(input.resourceType, input.resourceId, input.granteeUserId),
    );
    if (!share) return Promise.reject(new NotFoundException("Share not found"));
    if (input.write !== undefined) share.permWrite = input.write;
    if (input.grant !== undefined) share.permGrant = input.grant;
    return Promise.resolve();
  }

  revoke(type: string, id: string, granteeUserId: string): Promise<void> {
    this.shares.delete(this.key(type, id, granteeUserId));
    return Promise.resolve();
  }

  setResourceOwner(
    type: string,
    id: string,
    ownerUserId: string,
  ): Promise<void> {
    this.owners.set(this.key(type, id), ownerUserId);
    return Promise.resolve();
  }
}

export interface IntegrationApp {
  app: INestApplication;
  prisma: PrismaService;
  broker: TestBroker;
  sharing: FakeSharing;
  /** Signed identity headers of a browser session, verified for real. */
  as(userId: string): Record<string, string>;
  /** Another service's Keycloak token for this service. */
  service(caller: string): Promise<Record<string, string>>;
  close(): Promise<void>;
}

/**
 * The real app on its own migrated MySQL database and broker vhost. Stand-ins:
 * the OIDC issuer (a local test issuer the guards verify against), nexus-sharing
 * (membership, see FakeSharing) and nexus-user (usernames).
 */
export async function startApp(): Promise<IntegrationApp> {
  process.env["DATABASE_URL"] = await createTestDatabase();
  const broker = await createTestBroker();
  process.env["AMQP_URL"] = await broker.urlFor("realtime");

  const oidc = await createTestOidc();
  const headers = new Map<string, Record<string, string>>();
  for (const [userId, username] of Object.entries(USERNAMES)) {
    headers.set(
      userId,
      await oidc.headers({
        userId,
        email: `${username}@example.com`,
        username,
        roles: ["ROLE_USER"],
      }),
    );
  }

  const sharing = new FakeSharing();
  const users: Pick<UserClient, "findUsernames" | "findUsername"> = {
    findUsernames: (subs) =>
      Promise.resolve(
        new Map(subs.map((sub) => [sub, USERNAMES[sub] ?? null])),
      ),
    findUsername: (sub) => Promise.resolve(USERNAMES[sub] ?? null),
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(OIDC_CONFIG)
    .useValue(oidc.config)
    .overrideProvider(SharingClient)
    .useValue(sharing)
    .overrideProvider(UserClient)
    .useValue(users)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  // Consumers declare their queues once the broker connection is up. Waiting
  // here keeps a short test file from closing the app mid-setup, which
  // amqp-connection-manager reports as an unhandled "Channel ended" error.
  const amqp = app.get(AmqpConnection);
  await Promise.all([
    amqp.consumeChannel.waitForConnect(),
    amqp.publishChannel.waitForConnect(),
  ]);

  return {
    app,
    prisma: app.get(PrismaService),
    broker,
    sharing,
    as(userId) {
      const set = headers.get(userId);
      if (!set) throw new Error(`no identity for ${userId}`);
      return set;
    },
    async service(caller) {
      const token = await oidc.serviceToken(caller, "nexus-realtime");
      return { Authorization: `Bearer ${token}` };
    },
    async close() {
      await app.close();
      await broker.close();
    },
  };
}

/** Polls `check` until it stops throwing (consumers attach asynchronously). */
export async function eventually<T>(
  check: () => Promise<T>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
