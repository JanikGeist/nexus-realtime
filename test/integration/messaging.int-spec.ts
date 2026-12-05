import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import request = require("supertest");
import {
  COMMANDS_EXCHANGE,
  createEnvelope,
  EVENTS_EXCHANGE,
} from "@nexusofconstructs/messaging";
import {
  DELETED_USER_ID,
  USER_DELETED,
} from "../../src/chat/user-cleanup.consumer";
import { SHARE_REVOKED } from "../../src/realtime/share-revocations.consumer";
import { SEND_NOTIFICATION_COMMAND } from "../../src/notifications/notifications.client";
import {
  ALICE,
  BOB,
  CAROL,
  eventually,
  startApp,
  type IntegrationApp,
} from "./harness";

describe("messaging (real RabbitMQ)", () => {
  let it_: IntegrationApp;
  let port: number;
  const open: IncomingMessage[] = [];
  const http = () => request(it_.app.getHttpServer());

  /** Alice's group room with Carol in it. */
  async function groupWithCarol(): Promise<string> {
    const room = await http()
      .post("/rooms")
      .set(it_.as(ALICE))
      .send({ title: `room ${randomUUID().slice(0, 8)}` })
      .expect(201);
    await it_.sharing.setResourceOwner("room", room.body.id, ALICE);
    await http()
      .post(`/rooms/${room.body.id}/members`)
      .set(it_.as(ALICE))
      .send({ username: "carol" })
      .expect((r) => expect(r.status).toBeLessThan(300));
    return room.body.id;
  }

  /** Carol's open stream, subscribed to `topic`. */
  function carolSubscribed(topic: string): Promise<() => string> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { port, host: "127.0.0.1", path: "/stream", headers: it_.as(CAROL) },
        (res) => {
          open.push(res);
          let buffer = "";
          let subscribed = false;
          res.on("data", (chunk: Buffer) => {
            buffer += chunk.toString();
            const ready = /event: ready\ndata: (\{.*\})/.exec(buffer);
            if (!ready || subscribed) return;
            subscribed = true;
            void http()
              .post("/subscribe")
              .set(it_.as(CAROL))
              .send({
                connectionId: JSON.parse(ready[1]!).connectionId,
                topics: [topic],
              })
              .then((r) => {
                expect(r.body.subscribed).toEqual([topic]);
                resolve(() => buffer);
              }, reject);
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  const revoked = (resourceType: string, resourceId: string, userId: string) =>
    createEnvelope(
      SHARE_REVOKED,
      {
        shareId: randomUUID(),
        resourceType,
        resourceId,
        ownerUserId: ALICE,
        userId,
      },
      "nexus-sharing",
    );

  beforeAll(async () => {
    it_ = await startApp();
    await it_.app.listen(0, "127.0.0.1");
    port = (it_.app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const res of open) res.destroy();
    await it_.close();
  }, 30_000);

  it("ends a removed member's live subscription and local membership within seconds", async () => {
    const room = await groupWithCarol();
    await http()
      .post(`/rooms/${room}/messages`)
      .set(it_.as(CAROL))
      .send({ body: "hi" })
      .expect(201);
    const stream = await carolSubscribed(`room:${room}`);
    expect(
      await it_.prisma.roomMember.count({
        where: { roomId: room, userId: CAROL },
      }),
    ).toBe(1);

    // nexus-sharing has revoked her share and announces it.
    await it_.sharing.revoke("room", room, CAROL);
    await it_.broker.publishAs(
      "sharing",
      EVENTS_EXCHANGE,
      SHARE_REVOKED,
      revoked("room", room, CAROL),
    );

    await eventually(async () => {
      expect(stream()).toMatch(
        new RegExp(`event: revoked\\ndata: .*room:${room}`),
      );
    });
    await eventually(async () => {
      expect(
        await it_.prisma.roomMember.count({
          where: { roomId: room, userId: CAROL },
        }),
      ).toBe(0);
    });
  });

  it("notifies the room's other members of a message, and nobody outside it", async () => {
    const room = await groupWithCarol();
    const commands = await it_.broker.probe(
      COMMANDS_EXCHANGE,
      SEND_NOTIFICATION_COMMAND,
    );
    await http()
      .post(`/rooms/${room}/messages`)
      .set(it_.as(ALICE))
      .send({ body: "dinner at 8" })
      .expect(201);
    const sent = await commands.next(10_000);
    expect(sent).toMatchObject({
      userId: "realtime",
      body: {
        type: SEND_NOTIFICATION_COMMAND,
        data: { recipientUserId: CAROL, data: { roomId: room } },
      },
    });
    await commands.expectNone(500);
  });

  it("removes a deleted user's rooms, anonymises their messages and keeps their DMs", async () => {
    const room = await groupWithCarol();
    const dm = await http()
      .post("/rooms/dm")
      .set(it_.as(ALICE))
      .send({ userId: BOB })
      .expect((r) => expect(r.status).toBeLessThan(300));
    await http()
      .post(`/rooms/${dm.body.id}/messages`)
      .set(it_.as(ALICE))
      .send({ body: "bye" })
      .expect(201);
    const bobsRoom = await http()
      .post("/rooms")
      .set(it_.as(BOB))
      .send({ title: "bob's" })
      .expect(201);

    await it_.broker.publishAs(
      "user",
      EVENTS_EXCHANGE,
      USER_DELETED,
      createEnvelope(USER_DELETED, { userId: ALICE }, "nexus-user"),
    );

    await eventually(async () => {
      expect(await it_.prisma.room.count({ where: { id: room } })).toBe(0);
    });
    // The DM stays for Bob, no longer naming Alice as its creator.
    const kept = await it_.prisma.room.findUniqueOrThrow({
      where: { id: dm.body.id },
    });
    expect(kept.createdBy).toBe(DELETED_USER_ID);
    expect(await it_.prisma.message.count({ where: { senderId: ALICE } })).toBe(
      0,
    );
    expect(
      await it_.prisma.message.count({
        where: { roomId: dm.body.id, senderId: DELETED_USER_ID },
      }),
    ).toBe(1);
    expect(
      await it_.prisma.roomMember.count({ where: { userId: ALICE } }),
    ).toBe(0);
    expect(
      await it_.prisma.room.count({ where: { id: bobsRoom.body.id } }),
    ).toBe(1);
  });

  it("parks malformed events in each consumer's dead-letter queue", async () => {
    await it_.broker.publishAs(
      "sharing",
      EVENTS_EXCHANGE,
      SHARE_REVOKED,
      createEnvelope(SHARE_REVOKED, { userId: CAROL }, "nexus-sharing"),
    );
    await it_.broker.publishAs(
      "user",
      EVENTS_EXCHANGE,
      USER_DELETED,
      createEnvelope(USER_DELETED, {}, "nexus-user"),
    );
    await eventually(async () => {
      expect(
        await Promise.all([
          it_.broker.messageCount("realtime.sharing-grants.dlq"),
          it_.broker.messageCount("realtime.chat-revocations.dlq"),
          it_.broker.messageCount("realtime.user-cleanup.dlq"),
        ]),
      ).toEqual([1, 1, 1]);
    });
  });
});
