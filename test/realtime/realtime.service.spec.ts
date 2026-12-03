import { mockDeep, type DeepMockProxy } from "jest-mock-extended";
import {
  ConnectionRegistry,
  type Connection,
} from "../../src/realtime/connection.registry";
import { InMemoryEventBus } from "../../src/realtime/event-bus";
import { PresenceRegistry } from "../../src/realtime/presence.registry";
import { RealtimeService } from "../../src/realtime/realtime.service";
import { ReplayBuffer } from "../../src/realtime/replay.buffer";
import { TopicAuthorizer } from "../../src/realtime/topic-authorizer";

function makeConnection(id = "conn-1", userId = "user-1"): Connection {
  return {
    id,
    userId,
    username: "ann",
    subscriptions: new Map(),
    write: jest.fn().mockReturnValue(true),
    close: jest.fn(),
    isClosed: jest.fn().mockReturnValue(false),
  };
}

describe("RealtimeService", () => {
  let service: RealtimeService;
  let connections: ConnectionRegistry;
  let presence: PresenceRegistry;
  let bus: InMemoryEventBus;
  let replay: ReplayBuffer;
  let authorizer: DeepMockProxy<TopicAuthorizer>;

  beforeEach(() => {
    connections = new ConnectionRegistry();
    presence = new PresenceRegistry();
    bus = new InMemoryEventBus();
    replay = new ReplayBuffer();
    authorizer = mockDeep<TopicAuthorizer>();
    authorizer.mayRead.mockResolvedValue(true);
    service = new RealtimeService(
      connections,
      presence,
      bus,
      replay,
      authorizer as unknown as TopicAuthorizer,
    );
  });

  describe("publish", () => {
    it("records before emitting, so a reconnect can still ask for it", () => {
      service.publish("room:1", { type: "x", actorUserId: null });

      expect(replay.size("room:1")).toBe(1);
    });

    it("stamps the delivered frame with its replay id", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");
      (connection.write as jest.Mock).mockClear();

      service.publish("room:1", { type: "x", actorUserId: null });

      const [id] = (connection.write as jest.Mock).mock.calls[0]!;
      expect(id).toBeGreaterThan(0);
    });

    it("hides the internal id from the payload", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");
      (connection.write as jest.Mock).mockClear();

      service.publish("room:1", { type: "x", actorUserId: null });

      const [, , data] = (connection.write as jest.Mock).mock.calls[0]!;
      expect(data).not.toHaveProperty("__id");
    });

    it("keeps the real topic on the frame even if the payload names another", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");
      (connection.write as jest.Mock).mockClear();

      service.publish("room:1", {
        type: "x",
        actorUserId: null,
        topic: "room:2",
      });

      const [, , data] = (connection.write as jest.Mock).mock.calls[0]!;
      expect(data).toMatchObject({ topic: "room:1" });
    });
  });

  describe("subscribe", () => {
    it("refuses a topic the authorizer denies", async () => {
      authorizer.mayRead.mockResolvedValue(false);
      const connection = makeConnection();

      await expect(service.subscribe(connection, "room:1")).resolves.toBe(
        false,
      );
      expect(connection.subscriptions.size).toBe(0);
    });

    it("is idempotent", async () => {
      const connection = makeConnection();

      await service.subscribe(connection, "room:1");
      await service.subscribe(connection, "room:1");

      expect(bus.subscriberCount("room:1")).toBe(1);
    });

    it("delivers the subscriber its own arrival snapshot", async () => {
      const connection = makeConnection();

      await service.subscribe(connection, "room:1");

      const events = (connection.write as jest.Mock).mock.calls.map(
        (c) => c[1],
      );
      expect(events).toContain("presence");
    });
  });

  describe("subscribe limits and races (TKT-128)", () => {
    it("refuses a 201st topic without asking the authorizer", async () => {
      const connection = makeConnection();
      connections.add(connection);
      for (let i = 0; i < 200; i++)
        await expect(service.subscribe(connection, `room:${i}`)).resolves.toBe(
          true,
        );
      authorizer.mayRead.mockClear();

      await expect(service.subscribe(connection, "room:x")).resolves.toBe(
        false,
      );
      expect(authorizer.mayRead).not.toHaveBeenCalled();
      // A topic it already holds is still fine.
      await expect(service.subscribe(connection, "room:0")).resolves.toBe(true);
    });

    it("attaches nothing to a stream that closed during the check", async () => {
      const connection = makeConnection();
      connections.add(connection);
      let allow!: (v: boolean) => void;
      authorizer.mayRead.mockReturnValue(
        new Promise<boolean>((r) => (allow = r)),
      );

      const pending = service.subscribe(connection, "room:1");
      service.disconnect(connection.id);
      (connection.isClosed as jest.Mock).mockReturnValue(true);
      allow(true);

      await expect(pending).resolves.toBe(false);
      expect(connection.subscriptions.size).toBe(0);
      expect(presence.snapshot("room:1")).toEqual([]);
    });

    it("leaves no listener or presence behind when a multi-topic subscribe races a disconnect", async () => {
      const connection = makeConnection();
      connections.add(connection);
      const topics = ["room:1", "room:2", "room:3", "room:4"];
      // Every check answers "yes", but only after a turn of the event loop.
      authorizer.mayRead.mockImplementation(
        () => new Promise<boolean>((r) => setImmediate(() => r(true))),
      );

      // The way the controller does it: one topic after the other.
      const run = (async () => {
        for (const topic of topics) await service.subscribe(connection, topic);
      })();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(bus.subscriberCount("room:1")).toBe(1);

      // The tab goes away while a later topic is still being checked.
      service.disconnect(connection.id);
      (connection.isClosed as jest.Mock).mockReturnValue(true);
      await run;

      for (const topic of topics) {
        expect(bus.subscriberCount(topic)).toBe(0);
        expect(presence.snapshot(topic)).toEqual([]);
      }
      expect(connection.subscriptions.size).toBe(0);
    });

    it("subscribes a topic once when two calls race", async () => {
      const connection = makeConnection();
      connections.add(connection);
      const both = await Promise.all([
        service.subscribe(connection, "room:1"),
        service.subscribe(connection, "room:1"),
      ]);
      expect(both).toEqual([true, true]);
      (connection.write as jest.Mock).mockClear();

      service.publish("room:1", { type: "x", actorUserId: null });
      expect(connection.write).toHaveBeenCalledTimes(1);
    });
  });

  describe("unsubscribe", () => {
    it("detaches from the bus and the roster", async () => {
      const connection = makeConnection();
      await service.subscribe(connection, "room:1");

      service.unsubscribe(connection, "room:1");

      expect(bus.subscriberCount("room:1")).toBe(0);
      expect(presence.snapshot("room:1")).toEqual([]);
    });
  });

  describe("disconnect", () => {
    it("tears down every topic the connection held", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");
      await service.subscribe(connection, "room:2");

      service.disconnect(connection.id);

      expect(bus.subscriberCount("room:1")).toBe(0);
      expect(bus.subscriberCount("room:2")).toBe(0);
      expect(presence.presenceCount()).toBe(0);
      expect(connections.count()).toBe(0);
    });
  });

  describe("reauthorize", () => {
    it("drops a topic whose access ended, and tells the client", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");
      await service.subscribe(connection, "room:2");
      (connection.write as jest.Mock).mockClear();

      authorizer.mayRead.mockImplementation(
        async (topic: string) => topic !== "room:1",
      );
      await service.reauthorize(connection);

      const revoked = (connection.write as jest.Mock).mock.calls.filter(
        (c) => c[1] === "revoked",
      );
      expect(revoked).toHaveLength(1);
      expect(revoked[0]![2]).toEqual({ topic: "room:1" });
      expect(connection.subscriptions.has("room:1")).toBe(false);
      // The topic it still belongs to is left alone.
      expect(connection.subscriptions.has("room:2")).toBe(true);
    });

    it("leaves everything in place while access holds", async () => {
      const connection = makeConnection();
      connections.add(connection);
      await service.subscribe(connection, "room:1");

      await service.reauthorize(connection);

      expect(connection.subscriptions.has("room:1")).toBe(true);
    });
  });

  describe("reauthorizeUser", () => {
    it("drops the cache and re-checks every open stream of that user now", async () => {
      const tab1 = makeConnection("tab-1");
      const tab2 = makeConnection("tab-2");
      const other = makeConnection("other", "user-2");
      for (const c of [tab1, tab2, other]) {
        connections.add(c);
        await service.subscribe(c, "trip:1");
      }
      authorizer.mayRead.mockImplementation(
        async (topic: string, userId: string) =>
          !(topic === "trip:1" && userId === "user-1"),
      );

      const dropped = await service.reauthorizeUser("user-1");

      expect(authorizer.invalidateUser).toHaveBeenCalledWith("user-1");
      expect(dropped).toBe(2);
      expect(tab1.subscriptions.has("trip:1")).toBe(false);
      expect(tab2.subscriptions.has("trip:1")).toBe(false);
      expect(other.subscriptions.has("trip:1")).toBe(true);
      const revoked = (tab1.write as jest.Mock).mock.calls.filter(
        (c) => c[1] === "revoked",
      );
      expect(revoked[0]![2]).toEqual({ topic: "trip:1" });
    });

    it("does nothing for a user without open streams", async () => {
      await expect(service.reauthorizeUser("nobody")).resolves.toBe(0);
    });
  });

  describe("sweep", () => {
    it("re-broadcasts a roster after evicting a silent connection", async () => {
      const stale = makeConnection("stale");
      const watcher = makeConnection("watcher", "user-2");
      await service.subscribe(stale, "room:1");
      await service.subscribe(watcher, "room:1");
      (watcher.write as jest.Mock).mockClear();

      service.sweep(Date.now() + 60_000);

      const events = (watcher.write as jest.Mock).mock.calls.map((c) => c[1]);
      expect(events).toContain("presence");
    });
  });

  describe("isPresent", () => {
    it("reports whether someone is watching a topic", async () => {
      const connection = makeConnection();
      await service.subscribe(connection, "room:1");

      expect(service.isPresent("room:1", "user-1")).toBe(true);
      expect(service.isPresent("room:1", "user-2")).toBe(false);
    });
  });
});
