import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { AppModule } from "../../src/app.module";
import { configureApp } from "../../src/app.setup";
import { PrismaService } from "../../src/prisma/prisma.service";
import { SharingClient } from "../../src/sharing/sharing.client";
import { RealtimeService } from "../../src/realtime/realtime.service";
import { ReplayBuffer } from "../../src/realtime/replay.buffer";
import { OIDC_CONFIG } from "@janikgeist/nexus-authz";
import { createTestOidc, type TestOidc } from "@janikgeist/nexus-authz/testing";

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
    configureApp(app);
    await app.init();
    const server = app.getHttpServer() as http.Server;
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    const ended = new Promise<void>((resolve) => {
      http
        .request({ port, path: "/stream", headers: IDENTITY }, (res) => {
          res.resume();
          res.on("end", resolve);
        })
        .end();
    });
    await openStream(port, "/stream", (b) => b.includes("event: ready"));

    // Without closing the streams, close() hangs until Jest's timeout.
    await app.close();
    await ended;
  }, 5000);
});
