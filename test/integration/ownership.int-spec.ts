import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import request = require("supertest");
import { openApiOperations } from "@nexusofconstructs/testing";
import { createEnvelope, EVENTS_EXCHANGE } from "@nexusofconstructs/messaging";
import { SHARE_REVOKED } from "../../src/realtime/share-revocations.consumer";
import {
  ALICE,
  BOB,
  CAROL,
  eventually,
  startApp,
  type IntegrationApp,
} from "./harness";

/**
 * Who may do what in Alice's rooms, on a real database, rebuilt before every
 * case: her group room (Carol is a member without the right to invite) with a
 * message, her DM with Carol with a message, and a room linked to her trip.
 * Each case is one caller doing one thing they must not: Bob (an outsider),
 * Carol (a member overstepping), a browser on /internal, or a service
 * publishing where it has no business. Rooms, members and messages must be
 * unchanged afterwards, and no response may reveal what was said or Alice's
 * room ids to someone who didn't send them. Every route is listed: a new one
 * without an entry fails "covers every route".
 */
interface World {
  group: string;
  dm: string;
  linked: string;
  trip: string;
  message: string;
  dmMessage: string;
  tag: string;
  /** Alice's open stream, for the cases that try to use it. */
  aliceConnection: string;
}

type Method = "get" | "post" | "patch" | "delete";
type Auth = (it: IntegrationApp) => Promise<Record<string, string>>;

const user =
  (userId: string): Auth =>
  (it) =>
    Promise.resolve(it.as(userId));
const service =
  (caller: string): Auth =>
  (it) =>
    it.service(caller);

interface Case {
  name: string;
  operation: string;
  auth: Auth;
  call: (w: World) => { path: string; body?: object };
  status: number | number[];
}

const R = "/rooms/{id}";
const outsider = (
  operation: string,
  call: Case["call"],
  status: Case["status"] = 404,
): Case => ({
  name: `Bob: ${operation}`,
  operation,
  auth: user(BOB),
  call,
  status,
});

const CASES: Case[] = [
  outsider(`GET ${R}`, (w) => ({ path: `/rooms/${w.group}` })),
  outsider(`PATCH ${R}`, (w) => ({
    path: `/rooms/${w.group}`,
    body: { title: "x" },
  })),
  outsider(`GET ${R}/members`, (w) => ({ path: `/rooms/${w.group}/members` })),
  outsider(`POST ${R}/members`, (w) => ({
    path: `/rooms/${w.group}/members`,
    body: { username: "bob" },
  })),
  outsider(`PATCH ${R}/members/{userId}`, (w) => ({
    path: `/rooms/${w.group}/members/${CAROL}`,
    body: { canInvite: true },
  })),
  outsider(`DELETE ${R}/members/{userId}`, (w) => ({
    path: `/rooms/${w.group}/members/${CAROL}`,
  })),
  outsider(`GET ${R}/messages`, (w) => ({
    path: `/rooms/${w.group}/messages`,
  })),
  outsider(`POST ${R}/messages`, (w) => ({
    path: `/rooms/${w.group}/messages`,
    body: { body: "bob was here" },
  })),
  outsider(`PATCH ${R}/messages/{messageId}`, (w) => ({
    path: `/rooms/${w.group}/messages/${w.message}`,
    body: { body: "x" },
  })),
  outsider(`DELETE ${R}/messages/{messageId}`, (w) => ({
    path: `/rooms/${w.group}/messages/${w.message}`,
  })),
  outsider(`POST ${R}/read`, (w) => ({
    path: `/rooms/${w.group}/read`,
    body: { messageId: w.message },
  })),
  // The same for the DM and the trip's room.
  {
    ...outsider(`GET ${R}/messages`, (w) => ({
      path: `/rooms/${w.dm}/messages`,
    })),
    name: "Bob reads Alice's DM",
  },
  {
    ...outsider(`POST ${R}/messages`, (w) => ({
      path: `/rooms/${w.dm}/messages`,
      body: { body: "x" },
    })),
    name: "Bob writes into Alice's DM",
  },
  {
    ...outsider(`GET ${R}/messages`, (w) => ({
      path: `/rooms/${w.linked}/messages`,
    })),
    name: "Bob reads the trip's room",
  },
  // Someone else's stream id is a 410, like an unknown one.
  {
    name: "Bob subscribes Alice's stream",
    operation: "POST /subscribe",
    auth: user(BOB),
    call: (w) => ({
      path: "/subscribe",
      body: { connectionId: w.aliceConnection, topics: [`room:${w.group}`] },
    }),
    status: 410,
  },
  {
    name: "Bob unsubscribes Alice's stream",
    operation: "POST /unsubscribe",
    auth: user(BOB),
    call: (w) => ({
      path: "/unsubscribe",
      body: { connectionId: w.aliceConnection, topics: [`room:${w.group}`] },
    }),
    status: 410,
  },
  {
    name: "Bob beats on Alice's stream",
    operation: "POST /presence",
    auth: user(BOB),
    call: (w) => ({
      path: "/presence",
      body: {
        connectionId: w.aliceConnection,
        topic: `room:${w.group}`,
        view: "viewing",
      },
    }),
    status: 410,
  },
  // A member without permGrant uses, but doesn't manage, the room.
  {
    name: "Carol invites Dave",
    operation: `POST ${R}/members`,
    auth: user(CAROL),
    call: (w) => ({
      path: `/rooms/${w.group}/members`,
      body: { username: "dave" },
    }),
    status: 403,
  },
  {
    name: "Carol gives herself the right to invite",
    operation: `PATCH ${R}/members/{userId}`,
    auth: user(CAROL),
    call: (w) => ({
      path: `/rooms/${w.group}/members/${CAROL}`,
      body: { canInvite: true },
    }),
    status: 403,
  },
  {
    name: "Carol renames the room",
    operation: `PATCH ${R}`,
    auth: user(CAROL),
    call: (w) => ({ path: `/rooms/${w.group}`, body: { title: "carol's" } }),
    status: 403,
  },
  {
    name: "Carol edits Alice's message",
    operation: `PATCH ${R}/messages/{messageId}`,
    auth: user(CAROL),
    call: (w) => ({
      path: `/rooms/${w.group}/messages/${w.message}`,
      body: { body: "x" },
    }),
    status: 403,
  },
  {
    name: "Carol deletes Alice's message",
    operation: `DELETE ${R}/messages/{messageId}`,
    auth: user(CAROL),
    call: (w) => ({ path: `/rooms/${w.group}/messages/${w.message}` }),
    status: 403,
  },
  // /internal is for services, each within its own resource types.
  {
    name: "Bob's browser session publishes",
    operation: "POST /internal/publish",
    auth: user(BOB),
    call: (w) => ({
      path: "/internal/publish",
      body: { topic: `room:${w.group}`, type: "message.created" },
    }),
    status: 401,
  },
  {
    name: "nexus-mcp publishes into a chat room",
    operation: "POST /internal/publish",
    auth: service("nexus-mcp"),
    call: (w) => ({
      path: "/internal/publish",
      body: { topic: `room:${w.group}`, type: "message.created" },
    }),
    status: 403,
  },
  {
    name: "nexus-notifications publishes into a chat room",
    operation: "POST /internal/publish",
    auth: service("nexus-notifications"),
    call: (w) => ({
      path: "/internal/publish",
      body: { topic: `room:${w.group}`, type: "message.created" },
    }),
    status: 403,
  },
  {
    name: "nexus-vacations publishes into a chat room",
    operation: "POST /internal/publish",
    auth: service("nexus-vacations"),
    call: (w) => ({
      path: "/internal/publish",
      body: { topic: `room:${w.group}`, type: "message.created" },
    }),
    status: 403,
  },
  {
    name: "Bob's browser session opens a linked room",
    operation: "POST /internal/rooms",
    auth: user(BOB),
    call: (w) => ({
      path: "/internal/rooms",
      body: { sourceType: "trip", sourceId: w.trip, createdBy: BOB },
    }),
    status: 401,
  },
  {
    name: "a service outside ALLOWED_CALLERS closes the trip's room",
    operation: "DELETE /internal/rooms",
    auth: service("nexus-todos"),
    call: (w) => ({
      path: "/internal/rooms",
      body: { sourceType: "trip", sourceId: w.trip },
    }),
    status: [401, 403],
  },
];

/** Bob's own: allowed, but never Alice's rooms or words. */
const OWN = [
  { operation: "GET /health", method: "get" as const, path: "/health" },
  { operation: "GET /rooms", method: "get" as const, path: "/rooms" },
  {
    operation: "POST /rooms",
    method: "post" as const,
    path: "/rooms",
    body: { title: "bob's" },
  },
  {
    operation: "POST /rooms/dm",
    method: "post" as const,
    path: "/rooms/dm",
    body: { userId: CAROL },
  },
];

/** Long-lived: covered by the stream tests. */
const STREAM = ["GET /stream"];

interface Stream {
  res: IncomingMessage;
  connectionId: string;
  text(): string;
}

describe("rooms, messages and streams (real MySQL)", () => {
  let it_: IntegrationApp;
  let w: World;
  let port: number;
  const streams: Stream[] = [];

  async function send(
    auth: Auth,
    method: Method,
    { path, body }: { path: string; body?: object },
  ) {
    const req = request(it_.app.getHttpServer())
      [method](path)
      .set(await auth(it_));
    return body ? req.send(body) : req;
  }

  /** Opens a stream and waits for its `ready` event. */
  function openStream(userId: string): Promise<Stream> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { port, host: "127.0.0.1", path: "/stream", headers: it_.as(userId) },
        (res) => {
          let buffer = "";
          res.on("data", (chunk: Buffer) => {
            buffer += chunk.toString();
            const ready = /event: ready\ndata: (\{.*\})/.exec(buffer);
            if (ready && !streams.some((s) => s.res === res)) {
              const stream: Stream = {
                res,
                connectionId: JSON.parse(ready[1]!).connectionId,
                text: () => buffer,
              };
              streams.push(stream);
              resolve(stream);
            }
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  const rows = () =>
    Promise.all([
      it_.prisma.room.findMany({ orderBy: { id: "asc" } }),
      it_.prisma.roomMember.findMany({
        orderBy: [{ roomId: "asc" }, { userId: "asc" }],
      }),
      it_.prisma.message.findMany({ orderBy: { id: "asc" } }),
    ]);

  function expectNoLeak(text: string, sent: string): void {
    for (const value of Object.values(w)) {
      if (!sent.includes(value)) expect(text).not.toContain(value);
    }
  }

  beforeAll(async () => {
    it_ = await startApp();
    await it_.app.listen(0, "127.0.0.1");
    port = (it_.app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const s of streams) s.res.destroy();
    await it_.close();
  }, 30_000);

  beforeEach(async () => {
    await it_.prisma.$transaction([
      it_.prisma.message.deleteMany(),
      it_.prisma.roomMember.deleteMany(),
      it_.prisma.room.deleteMany(),
    ]);
    it_.sharing.owners.clear();
    it_.sharing.shares.clear();

    const tag = `alice${randomUUID().slice(0, 8)}`;
    const group = (
      await send(user(ALICE), "post", {
        path: "/rooms",
        body: { title: `${tag} room` },
      })
    ).body.id as string;
    // Registered in the background; the owner must be on record for the checks.
    await it_.sharing.setResourceOwner("room", group, ALICE);
    await send(user(ALICE), "post", {
      path: `/rooms/${group}/members`,
      body: { username: "carol" },
    }).then((r) => expect(r.status).toBeLessThan(300));
    const message = (
      await send(user(ALICE), "post", {
        path: `/rooms/${group}/messages`,
        body: { body: `${tag} says hi` },
      })
    ).body.id as string;
    const dm = (
      await send(user(ALICE), "post", {
        path: "/rooms/dm",
        body: { userId: CAROL },
      })
    ).body.id as string;
    const dmMessage = (
      await send(user(ALICE), "post", {
        path: `/rooms/${dm}/messages`,
        body: { body: `${tag} whispers` },
      })
    ).body.id as string;
    const trip = randomUUID();
    await it_.sharing.setResourceOwner("trip", trip, ALICE);
    const linked = (
      await send(service("nexus-vacations"), "post", {
        path: "/internal/rooms",
        body: {
          sourceType: "trip",
          sourceId: trip,
          createdBy: ALICE,
          title: `${tag} trip`,
        },
      })
    ).body.id as string;
    const aliceStream = await openStream(ALICE);
    w = {
      group,
      dm,
      linked,
      trip,
      message,
      dmMessage,
      tag,
      aliceConnection: aliceStream.connectionId,
    };
    expect(Object.values(w).every(Boolean)).toBe(true);
  });

  it("covers every route of the API", () => {
    const document = SwaggerModule.createDocument(
      it_.app,
      new DocumentBuilder().build(),
    );
    const listed = new Set([
      ...CASES.map((c) => c.operation),
      ...OWN.map((c) => c.operation),
      ...STREAM,
    ]);
    expect(openApiOperations(document)).toEqual([...listed].sort());
  });

  it.each(CASES)(
    "$name: $status, nothing changes",
    async ({ operation, auth, call, status }) => {
      const before = await rows();
      const sent = call(w);
      const method = operation.split(" ")[0]!.toLowerCase() as Method;
      const res = await send(auth, method, sent);
      expect([status].flat()).toContain(res.status);
      expectNoLeak(res.text, sent.path + JSON.stringify(sent.body ?? {}));
      expect(await rows()).toEqual(before);
    },
  );

  it.each(OWN)(
    "$operation for Bob never reaches or reveals Alice's rooms",
    async ({ method, path, body }) => {
      const res = await send(user(BOB), method, { path, body });
      expect(res.status).toBeLessThan(300);
      expectNoLeak(res.text, path + JSON.stringify(body ?? {}));
    },
  );

  it("refuses Bob a subscription to her rooms and streams him none of their messages", async () => {
    const bob = await openStream(BOB);
    const carol = await openStream(CAROL);
    const topics = [`room:${w.group}`, `room:${w.dm}`, `room:${w.linked}`];
    const denied = await send(user(BOB), "post", {
      path: "/subscribe",
      body: { connectionId: bob.connectionId, topics },
    });
    expect(denied.body).toEqual({ subscribed: [], denied: topics });
    // The bell and the approvals banner are one user's own feed, nobody else's.
    const feeds = [`notifications:${ALICE}`, `mcp-approvals:${ALICE}`];
    const deniedFeeds = await send(user(BOB), "post", {
      path: "/subscribe",
      body: { connectionId: bob.connectionId, topics: feeds },
    });
    expect(deniedFeeds.body).toEqual({ subscribed: [], denied: feeds });
    const ownFeed = await send(user(BOB), "post", {
      path: "/subscribe",
      body: {
        connectionId: bob.connectionId,
        topics: [`notifications:${BOB}`],
      },
    });
    expect(ownFeed.body).toEqual({
      subscribed: [`notifications:${BOB}`],
      denied: [],
    });
    // Presence is only for topics the stream joined.
    await send(user(BOB), "post", {
      path: "/presence",
      body: {
        connectionId: bob.connectionId,
        topic: `room:${w.group}`,
        view: "viewing",
      },
    }).then((r) => expect(r.status).toBe(410));

    const allowed = await send(user(CAROL), "post", {
      path: "/subscribe",
      body: { connectionId: carol.connectionId, topics: [`room:${w.group}`] },
    });
    expect(allowed.body.subscribed).toEqual([`room:${w.group}`]);

    // The stream announces a message by id; the client then fetches it.
    const created = await send(user(ALICE), "post", {
      path: `/rooms/${w.group}/messages`,
      body: { body: `${w.tag} again` },
    });
    expect(created.status).toBe(201);
    const announced = created.body.id as string;
    const deadline = Date.now() + 5_000;
    while (!carol.text().includes(announced) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(carol.text()).toContain(announced);
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const secret of [announced, w.group, w.dm, w.linked, w.tag]) {
      expect(bob.text()).not.toContain(secret);
    }
  });

  it("drops a member from the trip's room as soon as the trip stops sharing", async () => {
    await it_.sharing.grant({
      resourceType: "trip",
      resourceId: w.trip,
      ownerUserId: ALICE,
      granteeUserId: BOB,
    });
    await send(user(BOB), "get", { path: `/rooms/${w.linked}/messages` }).then(
      (r) => expect(r.status).toBe(200),
    );
    // nexus-sharing revokes the trip share and announces it; the announcement
    // is what clears the 60 s access cache.
    await it_.sharing.revoke("trip", w.trip, BOB);
    await it_.broker.publishAs(
      "sharing",
      EVENTS_EXCHANGE,
      SHARE_REVOKED,
      createEnvelope(
        SHARE_REVOKED,
        {
          shareId: randomUUID(),
          resourceType: "trip",
          resourceId: w.trip,
          ownerUserId: ALICE,
          userId: BOB,
        },
        "nexus-sharing",
      ),
    );
    await eventually(async () => {
      const r = await send(user(BOB), "get", {
        path: `/rooms/${w.linked}/messages`,
      });
      expect(r.status).toBe(404);
    });
  });

  it("still lets the members do what they are meant to", async () => {
    await send(user(CAROL), "get", { path: `/rooms/${w.group}/messages` }).then(
      (r) => {
        expect(r.status).toBe(200);
        expect(r.text).toContain(w.tag);
      },
    );
    await send(user(CAROL), "post", {
      path: `/rooms/${w.dm}/messages`,
      body: { body: "hi back" },
    }).then((r) => expect(r.status).toBe(201));
    await send(user(ALICE), "patch", {
      path: `/rooms/${w.group}/members/${CAROL}`,
      body: { canInvite: true },
    }).then((r) => expect(r.status).toBeLessThan(300));
    await send(user(CAROL), "post", {
      path: `/rooms/${w.group}/members`,
      body: { username: "dave" },
    }).then((r) => expect(r.status).toBeLessThan(300));
  });
});
