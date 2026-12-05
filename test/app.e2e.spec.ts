import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import request = require("supertest");
import { AppModule } from "../src/app.module";
import { configureApp } from "../src/app.setup";
import { PrismaService } from "../src/prisma/prisma.service";
import { SharingClient } from "../src/sharing/sharing.client";
import { RoomsService } from "../src/chat/rooms.service";
import { MessagesService } from "../src/chat/messages.service";
import { RealtimeService } from "../src/realtime/realtime.service";
import { OIDC_CONFIG } from "@nexusofconstructs/authz";
import {
  createTestOidc,
  type TestOidc,
} from "@nexusofconstructs/authz/testing";

const USER = "11111111-1111-1111-1111-111111111111";
// Real v4 shapes: class-validator checks the version and variant nibbles, so
// a run of repeated digits is rejected before any handler sees it.
const ROOM = "22222222-2222-4222-8222-222222222222";
const OTHER_USER = "33333333-3333-4333-8333-333333333333";
let IDENTITY: Record<string, string>;
let oidc: TestOidc;

// Signed by a local test issuer, verified for real by the guard (TKT-126).
beforeAll(async () => {
  oidc = await createTestOidc();
  IDENTITY = await oidc.headers({
    userId: USER,
    email: "u@example.com",
    username: "u",
    roles: ["ROLE_USER"],
  });
});

describe("HTTP routing & validation (e2e)", () => {
  let app: INestApplication;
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
  });

  afterAll(async () => {
    await app.close();
  });

  it("serves /health without auth", async () => {
    await request(app.getHttpServer())
      .get("/health")
      .expect(200, { status: "ok" });
  });

  it("401s the stream without identity headers, as a Problem Details body", async () => {
    const res = await request(app.getHttpServer())
      .get("/stream")
      .set("X-Forwarded-Prefix", "/api/realtime")
      .expect(401)
      .expect("Content-Type", /^application\/problem\+json/);
    expect(res.body).toEqual({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
      detail: "Missing access token",
      instance: "/api/realtime/stream",
    });
  });

  it("401s the room list without identity headers", async () => {
    await request(app.getHttpServer()).get("/rooms").expect(401);
  });

  it("serves the room list under the stripped /api/chat prefix", async () => {
    prisma.roomMember.findMany.mockResolvedValue([]);
    sharing.grantedTo.mockResolvedValue([]);
    prisma.room.findMany.mockResolvedValue([]);

    await request(app.getHttpServer())
      .get("/rooms")
      .set(IDENTITY)
      .expect(200, { items: [], nextCursor: null });
    await request(app.getHttpServer())
      .get("/rooms")
      .query({ limit: 201 })
      .set(IDENTITY)
      .expect(400);
  });

  it("routes /rooms/dm to the DM handler, not the :id route", async () => {
    prisma.room.findUnique.mockResolvedValue(null);
    prisma.room.create.mockResolvedValue({ id: ROOM, kind: "DM" } as never);

    await request(app.getHttpServer())
      .post("/rooms/dm")
      .set(IDENTITY)
      .send({ userId: OTHER_USER })
      .expect(201);
  });

  it("410s a presence beat naming a connection that does not exist", async () => {
    // The client's move is to reopen the stream, not to retry the beat.
    await request(app.getHttpServer())
      .post("/presence")
      .set(IDENTITY)
      .send({ connectionId: ROOM, topic: "room:abc", view: "viewing" })
      .expect(410);
  });

  it("400s a malformed topic", async () => {
    await request(app.getHttpServer())
      .post("/subscribe")
      .set(IDENTITY)
      .send({ connectionId: ROOM, topics: ["no-colon"] })
      .expect(400);
  });

  it("400s an unknown field", async () => {
    await request(app.getHttpServer())
      .post("/rooms")
      .set(IDENTITY)
      .send({ title: "General", surprise: true })
      .expect(400);
  });

  it("400s an empty message body", async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${ROOM}/messages`)
      .set(IDENTITY)
      .send({ body: "" })
      .expect(400);
  });

  it("rejects an internal publish with no service token", async () => {
    await request(app.getHttpServer())
      .post("/internal/publish")
      .send({ topic: "room:abc", type: "x" })
      .expect(401);
  });

  describe("POST /internal/publish", () => {
    /** The caller's own token, or with `userId` one it exchanged for that user. */
    function tokenFor(caller: string, userId?: string): Promise<string> {
      return oidc.serviceToken(caller, "nexus-realtime", { userId });
    }

    it("lets a caller publish into its own topic type, with the envelope winning over data", async () => {
      const publish = jest.spyOn(app.get(RealtimeService), "publish");

      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${await tokenFor("nexus-mcp")}`)
        .send({
          topic: `mcp-approvals:${USER}`,
          type: "approval.created",
          data: {
            approvalId: "a-1",
            type: "approval.decided",
            actorUserId: OTHER_USER,
          },
        })
        .expect(202);

      expect(publish).toHaveBeenCalledWith(`mcp-approvals:${USER}`, {
        approvalId: "a-1",
        type: "approval.created",
        actorUserId: null,
      });
      publish.mockRestore();
    });

    it("takes the actor from an exchanged token's sub", async () => {
      const publish = jest.spyOn(app.get(RealtimeService), "publish");

      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${await tokenFor("nexus-mcp", USER)}`)
        .send({ topic: `mcp-approvals:${USER}`, type: "approval.created" })
        .expect(202);

      expect(publish).toHaveBeenCalledWith(`mcp-approvals:${USER}`, {
        type: "approval.created",
        actorUserId: USER,
      });
      publish.mockRestore();
    });

    it("400s an actor in the body: it only comes from the token", async () => {
      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${await tokenFor("nexus-mcp")}`)
        .send({
          topic: `mcp-approvals:${USER}`,
          type: "approval.created",
          actorUserId: OTHER_USER,
        })
        .expect(400);
    });

    it("401s a token addressed to another service", async () => {
      const token = await oidc.serviceToken("nexus-mcp", "nexus-sharing");
      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${token}`)
        .send({ topic: `mcp-approvals:${USER}`, type: "approval.created" })
        .expect(401);
    });

    it("403s a caller publishing outside its topic types", async () => {
      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${await tokenFor("nexus-mcp")}`)
        .send({ topic: `room:${ROOM}`, type: "message.created" })
        .expect(403);
    });

    it("lets nexus-notifications publish into notifications topics only", async () => {
      const publish = jest.spyOn(app.get(RealtimeService), "publish");
      const token = await tokenFor("nexus-notifications");

      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${token}`)
        .send({
          topic: `notifications:${USER}`,
          type: "notification.created",
          data: { id: "n-1" },
        })
        .expect(202);
      expect(publish).toHaveBeenCalledWith(`notifications:${USER}`, {
        id: "n-1",
        type: "notification.created",
        actorUserId: null,
      });
      publish.mockRestore();

      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${token}`)
        .send({ topic: `room:${ROOM}`, type: "message.created" })
        .expect(403);
      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${token}`)
        .send({ topic: `mcp-approvals:${USER}`, type: "approval.created" })
        .expect(403);
    });

    it("403s an allowed caller that may not publish at all", async () => {
      await request(app.getHttpServer())
        .post("/internal/publish")
        .set("authorization", `Bearer ${await tokenFor("nexus-vacations")}`)
        .send({ topic: `mcp-approvals:${USER}`, type: "approval.created" })
        .expect(403);
    });
  });

  it("rejects an internal room open with no service token", async () => {
    await request(app.getHttpServer())
      .post("/internal/rooms")
      .send({})
      .expect(401);
  });

  describe("POST /internal/rooms", () => {
    const TRIP = "44444444-4444-4444-8444-444444444444";

    /** nexus-vacations' own token: it names the trip's owner itself (TKT-125). */
    function serviceToken(): Promise<string> {
      return oidc.serviceToken("nexus-vacations", "nexus-realtime");
    }

    it("400s an open without its creator or with a non-uuid one", async () => {
      for (const createdBy of [undefined, "not-a-uuid"]) {
        await request(app.getHttpServer())
          .post("/internal/rooms")
          .set("authorization", `Bearer ${await serviceToken()}`)
          .send({
            sourceType: "trip",
            sourceId: TRIP,
            title: "Iceland",
            createdBy,
          })
          .expect(400);
      }
    });

    it("opens the room with the owner the calling service names", async () => {
      const open = jest
        .spyOn(app.get(RoomsService), "openLinked")
        .mockResolvedValue({ id: ROOM } as never);

      await request(app.getHttpServer())
        .post("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken()}`)
        .send({
          sourceType: "trip",
          sourceId: TRIP,
          title: "Iceland",
          createdBy: OTHER_USER,
        })
        .expect(201);

      expect(open).toHaveBeenCalledWith("trip", TRIP, "Iceland", OTHER_USER);
      open.mockRestore();
    });
  });

  describe("DELETE /internal/rooms", () => {
    const TRIP = "44444444-4444-4444-8444-444444444444";

    function serviceToken(caller = "nexus-vacations"): Promise<string> {
      return oidc.serviceToken(caller, "nexus-realtime");
    }

    it("rejects a close with no service token", async () => {
      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .send({ sourceType: "trip", sourceId: TRIP })
        .expect(401);
    });

    it("rejects a caller that is not allowed", async () => {
      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken("nexus-impostor")}`)
        .send({ sourceType: "trip", sourceId: TRIP })
        .expect(403);
    });

    it("rejects a non-uuid sourceId", async () => {
      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken()}`)
        .send({ sourceType: "trip", sourceId: "not-a-uuid" })
        .expect(400);
    });

    it("rejects an unknown body key", async () => {
      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken()}`)
        .send({ sourceType: "trip", sourceId: TRIP, roomId: ROOM })
        .expect(400);
    });

    it("closes the room for a source that has one", async () => {
      prisma.room.findUnique.mockResolvedValue({
        id: ROOM,
        kind: "LINKED",
        title: "Iceland",
        createdBy: OTHER_USER,
        sourceType: "trip",
        sourceId: TRIP,
        dmKey: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken()}`)
        .send({ sourceType: "trip", sourceId: TRIP })
        .expect(204);

      expect(prisma.room.delete).toHaveBeenCalledWith({ where: { id: ROOM } });
    });

    it("is a no-op for a source with no room", async () => {
      prisma.room.findUnique.mockResolvedValue(null);

      await request(app.getHttpServer())
        .delete("/internal/rooms")
        .set("authorization", `Bearer ${await serviceToken()}`)
        .send({ sourceType: "trip", sourceId: TRIP })
        .expect(204);
    });
  });
});

// The single-room read renders a room the way the list does, so the drawer's
// badge and member count match what the room list showed.
describe("GET /rooms/:id (e2e)", () => {
  let app: INestApplication;
  const rooms = mockDeep<RoomsService>();
  const messages = mockDeep<MessagesService>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaService>())
      .overrideProvider(RoomsService)
      .useValue(rooms)
      .overrideProvider(MessagesService)
      .useValue(messages)
      .overrideProvider(OIDC_CONFIG)
      .useValue(oidc.config)
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("adds unread, the member count and at most five faces", async () => {
    rooms.get.mockResolvedValue({ id: ROOM, kind: "LINKED" } as never);
    messages.unreadCounts.mockResolvedValue({ [ROOM]: 3 });
    const roster = Array.from({ length: 7 }, (_, i) => ({
      userId: `user-${i}`,
      username: `u${i}`,
      write: true,
      admin: i === 0,
    }));
    rooms.rosters.mockResolvedValue(
      new Map([[ROOM, { count: 7, members: roster.slice(0, 5) }]]),
    );

    const res = await request(app.getHttpServer())
      .get(`/rooms/${ROOM}`)
      .set(IDENTITY)
      .expect(200);

    expect(rooms.get).toHaveBeenCalledWith(ROOM, USER);
    expect(messages.unreadCounts).toHaveBeenCalledWith([ROOM], USER);
    expect(rooms.rosters).toHaveBeenCalledWith([expect.anything()], 5);
    expect(res.body).toMatchObject({ id: ROOM, unread: 3, memberCount: 7 });
    expect(res.body.members).toEqual(roster.slice(0, 5));
  });

  it.each([
    ["get", "/rooms/xyz"],
    ["patch", `/rooms/${ROOM}/messages/xyz`],
    ["delete", `/rooms/${ROOM}/messages/xyz`],
    ["patch", "/rooms/xyz/messages/22222222-2222-4222-8222-222222222222"],
  ])(
    "answers %s %s with a 404 before any lookup (no inline pattern under Express 5)",
    async (method, path) => {
      rooms.get.mockClear();
      messages.update.mockClear();
      messages.remove.mockClear();
      const res = await request(app.getHttpServer())
        [method as "get"](path)
        .set(IDENTITY)
        .send(method === "patch" ? { body: "edited" } : undefined)
        .expect(404)
        .expect("Content-Type", /^application\/problem\+json/);
      expect(res.body).toMatchObject({ status: 404, title: "Not Found" });
      expect(rooms.get).not.toHaveBeenCalled();
      expect(messages.update).not.toHaveBeenCalled();
      expect(messages.remove).not.toHaveBeenCalled();
    },
  );
});
