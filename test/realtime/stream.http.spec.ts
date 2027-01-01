import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import * as http from "node:http";
import request = require("supertest");
import type { AddressInfo } from "node:net";
import { AppModule } from "../../src/app.module";
import { configureApp } from "../../src/app.setup";
import { PrismaService } from "../../src/prisma/prisma.service";
import { SharingClient } from "../../src/sharing/sharing.client";
import { RealtimeService } from "../../src/realtime/realtime.service";
import { ReplayBuffer } from "../../src/realtime/replay.buffer";
import { ConnectionRegistry } from "../../src/realtime/connection.registry";
import { OIDC_CONFIG } from "@nexusofconstructs/authz";
import {
  createTestOidc,
  type TestOidc,
} from "@nexusofconstructs/authz/testing";

const USER = "11111111-1111-1111-1111-111111111111";
let IDENTITY: Record<string, string>;
let oidc: TestOidc;

// Signed by a local test issuer, verified for real by the guard (TKT-126).
beforeAll(async () => {
  oidc = await createTestOidc();
  IDENTITY = await oidc.headers({
    userId: USER,
    email: "u@example.com",
    username: "ann",
    roles: ["ROLE_USER"],
  });
});

/** Opens the stream and resolves once `read` says it has seen enough. */
function openStream(
  port: number,
  path: string,
  read: (buffer: string) => boolean,
  headers: Record<string, string> = {},
): Promise<{ body: string; end: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { port, path, headers: { ...IDENTITY, ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
          if (read(body)) resolve({ body, end: () => req.destroy() });
        });
        res.on("error", reject);
      },
    );
    req.on("error", (err) => {
      // destroy() after we have what we need surfaces here; ignore it.
      if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
    });
    req.end();
    setTimeout(
      () => reject(new Error("stream produced nothing in time")),
      4000,
    );
  });
}

function frames(
  body: string,
): { event: string; data: Record<string, unknown> }[] {
  return body
    .split("\n\n")
    .filter((block) => block.includes("event:"))
    .map((block) => {
      const event = /event: (.+)/.exec(block)?.[1] ?? "";
      const raw = /data: (.+)/.exec(block)?.[1] ?? "{}";
      return { event, data: JSON.parse(raw) as Record<string, unknown> };
    });
}

describe("SSE stream (http)", () => {
  let app: INestApplication;
  let server: http.Server;
  let port: number;
  let prisma: DeepMockProxy<PrismaService>;
  let sharing: DeepMockProxy<SharingClient>;

  beforeAll(async () => {
    prisma = mockDeep<PrismaService>();
    sharing = mockDeep<SharingClient>();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(SharingClient)
      .useValue(sharing)
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    server = app.getHttpServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  it("opens with a retry hint and a ready frame carrying the connection id", async () => {
    const { body, end } = await openStream(port, "/stream", (b) =>
      b.includes("event: ready"),
    );
    end();

    // retry: is what drives the browser's own reconnect backoff.
    expect(body).toContain("retry: 3000");

    const ready = frames(body).find((f) => f.event === "ready")!;
    expect(ready.data).toMatchObject({ userId: USER, heartbeatMs: 20000 });
    expect(typeof ready.data["connectionId"]).toBe("string");
  });

  it("sets the headers that stop a proxy buffering the stream", async () => {
    const res = await new Promise<http.IncomingMessage>((resolve) => {
      const req = http.request(
        { port, path: "/stream", headers: IDENTITY },
        resolve,
      );
      req.end();
      setTimeout(() => req.destroy(), 2000);
    });

    expect(res.headers["content-type"]).toContain("text/event-stream");
    // no-transform tells a compressing proxy to keep its hands off.
    expect(res.headers["cache-control"]).toContain("no-transform");
    expect(res.headers["x-accel-buffering"]).toBe("no");
  });

  it("subscribes to topics named on the initial GET", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const { body, end } = await openStream(
      port,
      "/stream?topics=room:abc",
      (b) => b.includes("event: subscribed"),
    );
    end();

    const subscribed = frames(body).find((f) => f.event === "subscribed")!;
    // One round trip instead of three, which is what a reconnect needs.
    expect(subscribed.data["topics"]).toEqual(["room:abc"]);
  });

  it("escapes markup in a frame without changing its value", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "<script>",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const { body, end } = await openStream(
      port,
      "/stream?topics=room:%3Cscript%3E",
      (b) => b.includes("event: subscribed"),
    );
    end();

    expect(body).not.toContain("<");
    const subscribed = frames(body).find((f) => f.event === "subscribed")!;
    expect(subscribed.data["topics"]).toEqual(["room:<script>"]);
  });

  it("does not subscribe a topic the user is not a member of", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "secret",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: false,
      owner: false,
      permWrite: false,
      permGrant: false,
    });

    const { body, end } = await openStream(
      port,
      "/stream?topics=room:secret",
      (b) => b.includes("event: ready"),
    );
    end();

    expect(frames(body).some((f) => f.event === "subscribed")).toBe(false);
  });

  it("delivers a published event to a subscriber, with an id for resuming", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const realtime = app.get(RealtimeService);
    const streamed = openStream(port, "/stream?topics=room:abc", (b) =>
      b.includes("message.created"),
    );

    // Published after the subscription has had a moment to attach.
    setTimeout(() => {
      realtime.publish("room:abc", {
        type: "message.created",
        actorUserId: USER,
        messageId: "m-1",
      });
    }, 300);

    const { body, end } = await streamed;
    end();

    expect(body).toMatch(/id: \d+/);
    const message = frames(body).find((f) => f.event === "message.created")!;
    expect(message.data).toMatchObject({ topic: "room:abc", messageId: "m-1" });
  });

  it("replays a missed event under its real topic, even if the payload names another", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const realtime = app.get(RealtimeService);
    realtime.publish("room:abc", {
      type: "cursor.moved",
      actorUserId: null,
    });
    realtime.publish("room:abc", {
      type: "message.spoofed",
      actorUserId: null,
      topic: "room:other",
    });
    // Resume right after the first one, so only the second is replayed.
    const resumeFrom = app
      .get(ReplayBuffer)
      .since(0, ["room:abc"])!
      .filter((e) => e.event.type === "cursor.moved")
      .at(-1)!.id;
    const streamed = openStream(
      port,
      "/stream?topics=room:abc",
      (b) => b.includes("message.spoofed"),
      { "last-event-id": String(resumeFrom) },
    );

    const { body, end } = await streamed;
    end();

    const replayed = frames(body).find((f) => f.event === "message.spoofed")!;
    expect(replayed.data).toMatchObject({ topic: "room:abc" });
  });

  it("resumes from a lastEventId query param, for a client that had to open a new EventSource", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const realtime = app.get(RealtimeService);
    realtime.publish("room:abc", { type: "first", actorUserId: null });
    realtime.publish("room:abc", { type: "second", actorUserId: null });
    const firstId = app
      .get(ReplayBuffer)
      .since(0, ["room:abc"])!
      .find((e) => e.event.type === "first")!.id;

    const { body, end } = await openStream(
      port,
      `/stream?topics=room:abc&lastEventId=${firstId}`,
      (b) => b.includes("second"),
    );
    end();

    const types = frames(body).map((f) => f.event);
    expect(types).toContain("second");
    expect(types).not.toContain("first");
  });

  it("tells a client whose cursor predates this process to re-fetch", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const { body, end } = await openStream(
      port,
      "/stream?topics=room:abc&lastEventId=500",
      (b) => b.includes("event: missed"),
    );
    end();

    const missed = frames(body).find((f) => f.event === "missed")!;
    expect(missed.data).toMatchObject({
      complete: false,
      topics: ["room:abc"],
    });
  });

  it("announces presence to the topic on join", async () => {
    prisma.room.findUnique.mockResolvedValue({
      id: "abc",
      kind: "GROUP",
    } as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });

    const { body, end } = await openStream(
      port,
      "/stream?topics=room:abc",
      (b) => b.includes("event: presence"),
    );
    end();

    const presence = frames(body).find((f) => f.event === "presence")!;
    const members = presence.data["members"] as {
      userId: string;
      username: string;
    }[];
    // Subscribed before joining, so this client receives the snapshot its own
    // arrival produced.
    expect(members).toEqual([
      expect.objectContaining({ userId: USER, username: "ann" }),
    ]);
  });
});

describe("SSE stream limits (http)", () => {
  let app: INestApplication;
  let server: http.Server;
  let port: number;
  let registry: ConnectionRegistry;
  const OTHER = "22222222-2222-4222-8222-222222222222";
  let otherHeaders: Record<string, string>;

  /** Opens a stream as OTHER; resolves with its connection id and response. */
  function open(): Promise<{
    connectionId: string;
    res: http.IncomingMessage;
    req: http.ClientRequest;
  }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { port, path: "/stream", headers: otherHeaders },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          const onData = (chunk: string) => {
            body += chunk;
            const ready = frames(body).find((f) => f.event === "ready");
            if (!ready) return;
            res.off("data", onData);
            resolve({
              connectionId: ready.data["connectionId"] as string,
              res,
              req,
            });
          };
          res.on("data", onData);
        },
      );
      req.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
      });
      req.end();
    });
  }

  beforeAll(async () => {
    otherHeaders = await oidc.headers({
      userId: OTHER,
      email: "o@example.com",
      username: "otto",
      roles: ["ROLE_USER"],
    });
    const prisma = mockDeep<PrismaService>();
    const sharing = mockDeep<SharingClient>();
    prisma.room.findUnique.mockImplementation(((args: {
      where: { id: string };
    }) => Promise.resolve({ id: args.where.id, kind: "GROUP" })) as never);
    sharing.check.mockResolvedValue({
      member: true,
      owner: true,
      permWrite: true,
      permGrant: true,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(SharingClient)
      .useValue(sharing)
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    server = app.getHttpServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    port = (server.address() as AddressInfo).port;
    registry = app.get(ConnectionRegistry);
  });

  afterAll(async () => {
    await app.close();
  });

  it("closes a user's oldest stream when an 11th opens", async () => {
    const streams: Awaited<ReturnType<typeof open>>[] = [];
    for (let i = 0; i < 10; i++) streams.push(await open());
    const oldestEnded = new Promise<void>((resolve) => {
      streams[0]!.res.on("end", resolve);
      streams[0]!.res.resume();
    });

    const newest = await open();
    await oldestEnded;

    const open10 = registry.forUser(OTHER).map((c) => c.id);
    expect(open10).toHaveLength(10);
    expect(open10).not.toContain(streams[0]!.connectionId);
    expect(open10).toContain(newest.connectionId);
    for (const s of [...streams, newest]) s.req.destroy();
  });

  it("refuses a subscribe past 200 topics with a topic-limit 400", async () => {
    const { connectionId, req } = await open();
    const topics = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `room:r${from + i}`);
    for (let batch = 0; batch < 4; batch++) {
      await request(server)
        .post("/subscribe")
        .set(otherHeaders)
        .send({ connectionId, topics: topics(batch * 50, 50) })
        .expect(201);
    }
    // Topics it already holds still count as fine.
    await request(server)
      .post("/subscribe")
      .set(otherHeaders)
      .send({ connectionId, topics: topics(0, 10) })
      .expect(201);
    const res = await request(server)
      .post("/subscribe")
      .set(otherHeaders)
      .send({ connectionId, topics: ["room:one-more"] })
      .expect(400);
    expect(res.body).toMatchObject({
      status: 400,
      type: "https://nexusofconstructs.de/problems/topic-limit",
    });
    expect(registry.get(connectionId)!.subscriptions.size).toBe(200);
    req.destroy();
  });

  it("cuts a stream whose client stops reading", async () => {
    const { connectionId, res, req } = await open();
    await request(server)
      .post("/subscribe")
      .set(otherHeaders)
      .send({ connectionId, topics: ["room:flood"] })
      .expect(201);
    res.pause();

    const realtime = app.get(RealtimeService);
    const blob = "x".repeat(64 * 1024);
    for (let i = 0; i < 200 && registry.get(connectionId); i++) {
      realtime.publish("room:flood", {
        type: "flood",
        actorUserId: null,
        blob,
      });
      await new Promise((r) => setImmediate(r));
    }

    expect(registry.get(connectionId)).toBeUndefined();
    req.destroy();
  });
});

describe("SSE stream on shutdown (http)", () => {
  it("ends open streams so app.close() doesn't wait for them", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaService>())
      .overrideProvider(SharingClient)
      .useValue(mockDeep<SharingClient>())
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();
    const app = moduleRef.createNestApplication();
    let closed = false;
    let client: http.ClientRequest | undefined;
    let probe: { end: () => void } | undefined;
    try {
      configureApp(app);
      await app.init();
      const server = app.getHttpServer() as http.Server;
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as AddressInfo;

      const ended = new Promise<void>((resolve) => {
        client = http.request(
          { port, path: "/stream", headers: IDENTITY },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        client.on("error", () => undefined);
        client.end();
      });
      probe = await openStream(port, "/stream", (b) =>
        b.includes("event: ready"),
      );

      // Without closing the streams, close() hangs until Jest's timeout.
      await app.close();
      closed = true;
      await ended;
    } finally {
      // A failure above must not leave the server, sockets or broker retries
      // open, or Jest never exits and the CI job hangs.
      probe?.end();
      client?.destroy();
      if (!closed) await app.close();
    }
  }, 20000);
});

describe("SSE stream opened while shutting down (http)", () => {
  it("is ended right away, so it can't keep app.close() waiting", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaService>())
      .overrideProvider(SharingClient)
      .useValue(mockDeep<SharingClient>())
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();
    const app = moduleRef.createNestApplication();
    let client: http.ClientRequest | undefined;
    try {
      configureApp(app);
      await app.init();
      const server = app.getHttpServer() as http.Server;
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const { port } = server.address() as AddressInfo;

      // Shutdown has begun (the hook ran) while this request was still on its
      // way through the guards.
      app.get(ConnectionRegistry).closeAll();

      const ended = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        client = http.request(
          { port, path: "/stream", headers: IDENTITY },
          (res) => {
            res.resume();
            res.on("end", () => {
              clearTimeout(timer);
              resolve(true);
            });
          },
        );
        client.on("error", () => undefined);
        client.end();
      });
      expect(ended).toBe(true);
      expect(app.get(ConnectionRegistry).count()).toBe(0);
    } finally {
      client?.destroy();
      await app.close();
    }
  }, 20000);
});
