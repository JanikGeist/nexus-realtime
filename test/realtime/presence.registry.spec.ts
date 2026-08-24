import {
  PresenceRegistry,
  PRESENCE_TTL_MS,
} from "../../src/realtime/presence.registry";

describe("PresenceRegistry", () => {
  let registry: PresenceRegistry;

  beforeEach(() => {
    registry = new PresenceRegistry();
  });

  describe("snapshot", () => {
    it("collapses one person's tabs into a single member", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:1", "conn-b", "user-1", "ann", 2000);

      const [member] = registry.snapshot("room:1");

      expect(registry.snapshot("room:1")).toHaveLength(1);
      // The earliest connection is when they arrived, however many tabs later.
      expect(member!.since).toBe(1000);
    });

    it("lists a distinct view per tab", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:1", "conn-b", "user-1", "ann", 1000);
      registry.touch("room:1", "conn-b", "user-1", { kind: "composing" }, 1000);

      const [member] = registry.snapshot("room:1");

      expect(member!.views.map((v) => v.kind).sort()).toEqual([
        "composing",
        "viewing",
      ]);
    });

    it("orders views freshest first", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:1", "conn-b", "user-1", "ann", 1000);
      registry.touch("room:1", "conn-a", "user-1", { kind: "composing" }, 5000);

      const [member] = registry.snapshot("room:1");

      expect(member!.views[0]!.kind).toBe("composing");
    });

    it("is empty for a topic nobody is in", () => {
      expect(registry.snapshot("room:nobody")).toEqual([]);
    });
  });

  describe("touch", () => {
    it("reports a plain heartbeat as unchanged", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      // Broadcasting every beat would have each client re-rendering the roster
      // on every other client's timer.
      expect(
        registry.touch("room:1", "conn-a", "user-1", { kind: "viewing" }, 2000),
      ).toBe("unchanged");
    });

    it("reports a view change as changed", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      expect(
        registry.touch(
          "room:1",
          "conn-a",
          "user-1",
          { kind: "composing" },
          2000,
        ),
      ).toBe("changed");
    });

    it("reports an unknown connection", () => {
      expect(registry.touch("room:1", "ghost", "user-1", undefined, 2000)).toBe(
        "unknown",
      );
    });

    it("refuses a connection claimed by a different user", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      expect(
        registry.touch("room:1", "conn-a", "impostor", undefined, 2000),
      ).toBe("unknown");
    });
  });

  describe("leave", () => {
    it("does not remove a person who still has another tab open", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:1", "conn-b", "user-1", "ann", 1000);

      registry.leave("room:1", "conn-a");

      expect(registry.snapshot("room:1")).toHaveLength(1);
    });

    it("is idempotent", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      expect(registry.leave("room:1", "conn-a")).toBe(true);
      expect(registry.leave("room:1", "conn-a")).toBe(false);
    });
  });

  describe("sweep", () => {
    it("evicts a presence that stopped heartbeating", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      const changed = registry.sweep(1000 + PRESENCE_TTL_MS + 1);

      expect(changed).toEqual(["room:1"]);
      expect(registry.presenceCount()).toBe(0);
    });

    it("keeps one that missed a single beat", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      // The TTL is deliberately longer than twice the heartbeat interval.
      expect(registry.sweep(1000 + PRESENCE_TTL_MS)).toEqual([]);
      expect(registry.presenceCount()).toBe(1);
    });

    it("reports each affected topic once", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:1", "conn-b", "user-2", "bo", 1000);
      registry.join("room:2", "conn-c", "user-1", "ann", 1000);

      expect(registry.sweep(1000 + PRESENCE_TTL_MS + 1).sort()).toEqual([
        "room:1",
        "room:2",
      ]);
    });
  });

  describe("topicsFor", () => {
    it("finds every topic one connection is present in", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);
      registry.join("room:2", "conn-a", "user-1", "ann", 1000);
      registry.join("room:3", "conn-b", "user-1", "ann", 1000);

      expect(registry.topicsFor("conn-a").sort()).toEqual(["room:1", "room:2"]);
    });
  });

  describe("hasUser", () => {
    it("is true while any of that person's tabs is present", () => {
      registry.join("room:1", "conn-a", "user-1", "ann", 1000);

      expect(registry.hasUser("room:1", "user-1")).toBe(true);
      expect(registry.hasUser("room:1", "user-2")).toBe(false);
    });
  });
});
