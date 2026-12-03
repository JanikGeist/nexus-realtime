import request = require("supertest");
import { ALICE, BOB, CAROL, startApp, type IntegrationApp } from "./harness";

/**
 * The room list on a real database: one grouped unread count across rooms,
 * each counted from the viewer's own read cursor, and the facepile from one
 * batch roster.
 */
describe("room list (real MySQL)", () => {
  let it_: IntegrationApp;

  beforeAll(async () => {
    it_ = await startApp();
  });

  afterAll(async () => {
    await it_.close();
  }, 30_000);

  async function groupRoom(title: string): Promise<string> {
    const res = await request(it_.app.getHttpServer())
      .post("/rooms")
      .set(it_.as(ALICE))
      .send({ title })
      .expect(201);
    return res.body.id as string;
  }

  async function post(roomId: string, senderId: string, body: string) {
    return it_.prisma.message.create({ data: { roomId, senderId, body } });
  }

  it("counts unread per room from each cursor, never your own or deleted ones", async () => {
    const read = await groupRoom("read up to the second");
    const fresh = await groupRoom("never opened");
    const quiet = await groupRoom("nothing new");
    for (const room of [read, fresh, quiet]) {
      await it_.sharing.grant({
        resourceType: "room",
        resourceId: room,
        ownerUserId: ALICE,
        granteeUserId: BOB,
        write: true,
      });
    }

    await post(read, ALICE, "one");
    const second = await post(read, ALICE, "two");
    await post(read, ALICE, "three");
    await post(read, BOB, "mine");
    await it_.prisma.message.update({
      where: { id: (await post(read, CAROL, "gone")).id },
      data: { deletedAt: new Date() },
    });
    await post(fresh, ALICE, "a");
    await post(fresh, CAROL, "b");

    await request(it_.app.getHttpServer())
      .post(`/rooms/${read}/read`)
      .set(it_.as(BOB))
      .send({ messageId: second.id })
      .expect(204);

    const res = await request(it_.app.getHttpServer())
      .get("/rooms")
      .set(it_.as(BOB))
      .expect(200);
    const byId = new Map(
      (
        res.body.items as { id: string; unread: number; memberCount: number }[]
      ).map((r) => [r.id, r]),
    );

    expect(byId.get(read)).toMatchObject({ unread: 1, memberCount: 2 });
    expect(byId.get(fresh)).toMatchObject({ unread: 2, memberCount: 2 });
    expect(byId.get(quiet)).toMatchObject({ unread: 0, memberCount: 2 });
  });
});
