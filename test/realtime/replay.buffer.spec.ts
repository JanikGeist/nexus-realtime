import {
  ReplayBuffer,
  REPLAY_DEPTH,
  REPLAY_TTL_MS,
} from "../../src/realtime/replay.buffer";

function event(type = "message.created") {
  return { type, actorUserId: "user-1" };
}

describe("ReplayBuffer", () => {
  let buffer: ReplayBuffer;
  /** The id of the first event this buffer hands out. */
  const firstId = () => (buffer as unknown as { firstId: number }).firstId;

  beforeEach(() => {
    buffer = new ReplayBuffer();
  });

  describe("record", () => {
    it("stamps ids monotonically across topics", () => {
      // One cursor has to cover every topic a connection holds, so the sequence
      // is global rather than per topic.
      const a = buffer.record("room:1", event());
      const b = buffer.record("room:2", event());
      const c = buffer.record("room:1", event());

      expect([b.id - a.id, c.id - b.id]).toEqual([1, 1]);
    });

    it("drops the oldest past the depth cap", () => {
      for (let i = 0; i < REPLAY_DEPTH + 10; i++)
        buffer.record("room:1", event());

      expect(buffer.size("room:1")).toBe(REPLAY_DEPTH);
    });
  });

  describe("since", () => {
    it("returns only what came after the cursor", () => {
      buffer.record("room:1", event("a"));
      const cursor = buffer.record("room:1", event("b"));
      buffer.record("room:1", event("c"));

      const missed = buffer.since(cursor.id, ["room:1"]);

      expect(missed!.map((m) => m.event.type)).toEqual(["c"]);
    });

    it("merges topics back into one global order", () => {
      buffer.record("room:1", event("first"));
      buffer.record("room:2", event("second"));
      buffer.record("room:1", event("third"));

      const missed = buffer.since(0, ["room:1", "room:2"]);

      expect(missed!.map((m) => m.event.type)).toEqual([
        "first",
        "second",
        "third",
      ]);
    });

    it("returns null when the gap can no longer be filled honestly", () => {
      for (let i = 0; i < REPLAY_DEPTH + 5; i++)
        buffer.record("room:1", event());

      // Replaying what is left would hand the client a transcript with a silent
      // hole in it, so the caller is told to re-fetch instead.
      expect(buffer.since(firstId(), ["room:1"])).toBeNull();
    });

    it("reports a gap for a cursor from before this process started", () => {
      // A deploy empties the buffer; the client's cursor comes from the old
      // process. Answering "nothing missed" would hide every message published
      // in between, so it must be told to re-fetch.
      buffer.record("room:1", event("a"));
      const previousProcess = firstId() - 5_000;

      expect(buffer.since(previousProcess, ["room:1"])).toBeNull();
      expect(buffer.since(0, ["room:1"])).not.toBeNull();
    });

    it("does not mistake the global id sequence for a gap", () => {
      // room:2's first event is id 2 because room:1 took id 1. Per-topic ids are
      // deliberately not contiguous, so only a real eviction means a real gap.
      buffer.record("room:1", event("a"));
      buffer.record("room:2", event("b"));
      buffer.record("room:2", event("c"));

      expect(buffer.since(0, ["room:1", "room:2"])).not.toBeNull();
      expect(buffer.since(firstId(), ["room:2"])).not.toBeNull();
    });

    it("reports a gap only on the topic that actually lost events", () => {
      buffer.record("room:quiet", event("kept"));
      for (let i = 0; i < REPLAY_DEPTH + 5; i++)
        buffer.record("room:busy", event());

      expect(buffer.since(firstId(), ["room:busy"])).toBeNull();
      expect(buffer.since(firstId(), ["room:quiet"])).not.toBeNull();
    });

    it("reports a gap after entries expire out of a topic", () => {
      buffer.record("room:1", event("stale"), 1000);
      buffer.record("room:1", event("fresh"), 1000 + REPLAY_TTL_MS);
      buffer.prune(1000 + REPLAY_TTL_MS + 1);

      expect(buffer.since(0, ["room:1"])).toBeNull();
    });

    it("skips a topic it holds nothing for rather than failing", () => {
      buffer.record("room:1", event("a"));

      const missed = buffer.since(0, ["room:1", "room:untouched"]);

      expect(missed!.map((m) => m.event.type)).toEqual(["a"]);
    });

    it("withholds entries past their TTL", () => {
      const before = buffer.record("room:2", event("before"), 1000);
      buffer.record("room:1", event("stale"), 1000);
      buffer.record("room:1", event("fresh"), 1000 + REPLAY_TTL_MS);

      const missed = buffer.since(
        before.id,
        ["room:1"],
        1000 + REPLAY_TTL_MS + 1,
      );

      expect(missed!.map((m) => m.event.type)).toEqual(["fresh"]);
    });
  });

  describe("prune", () => {
    it("forgets a topic once everything in it has expired", () => {
      buffer.record("room:1", event(), 1000);

      buffer.prune(1000 + REPLAY_TTL_MS + 1);

      expect(buffer.size("room:1")).toBe(0);
    });

    it("keeps entries still within the TTL", () => {
      buffer.record("room:1", event(), 1000);

      buffer.prune(1000 + REPLAY_TTL_MS - 1);

      expect(buffer.size("room:1")).toBe(1);
    });
  });
});
