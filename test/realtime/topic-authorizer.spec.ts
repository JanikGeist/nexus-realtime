import {
  AUTHZ_CACHE_MS,
  TopicAuthorizer,
  type TopicResolver,
} from "../../src/realtime/topic-authorizer";

function resolver(mayRead: jest.Mock): TopicResolver {
  return { mayRead } as unknown as TopicResolver;
}

describe("TopicAuthorizer", () => {
  let authorizer: TopicAuthorizer;

  beforeEach(() => {
    authorizer = new TopicAuthorizer();
  });

  it("routes a topic to the resolver for its resource type", async () => {
    const mayRead = jest.fn().mockResolvedValue(true);
    authorizer.register("room", resolver(mayRead));

    await expect(authorizer.mayRead("room:abc", "user-1")).resolves.toBe(true);
    expect(mayRead).toHaveBeenCalledWith("abc", "user-1");
  });

  it("refuses a resource type nobody claimed", async () => {
    // Nobody has said who belongs on it, so nobody does.
    await expect(authorizer.mayRead("mystery:abc", "user-1")).resolves.toBe(
      false,
    );
  });

  it("refuses a malformed topic", async () => {
    authorizer.register("room", resolver(jest.fn().mockResolvedValue(true)));

    await expect(authorizer.mayRead("nocolon", "user-1")).resolves.toBe(false);
  });

  it("refuses when the membership service throws", async () => {
    const mayRead = jest.fn().mockRejectedValue(new Error("sharing is down"));
    authorizer.register("room", resolver(mayRead));

    // A membership service that is down must not silently open every topic.
    await expect(authorizer.mayRead("room:abc", "user-1")).resolves.toBe(false);
  });

  describe("caching", () => {
    it("reuses a positive answer within the window", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-1", 1000 + AUTHZ_CACHE_MS - 1);

      expect(mayRead).toHaveBeenCalledTimes(1);
    });

    it("re-asks once the window passes", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-1", 1000 + AUTHZ_CACHE_MS);

      expect(mayRead).toHaveBeenCalledTimes(2);
    });

    it("never caches a refusal", async () => {
      const mayRead = jest.fn().mockResolvedValue(false);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-1", 1001);

      // Letting someone in a minute late is a nuisance; letting them linger a
      // minute after losing access is a leak.
      expect(mayRead).toHaveBeenCalledTimes(2);
    });

    it("caches per user, not per topic", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-2", 1000);

      expect(mayRead).toHaveBeenCalledTimes(2);
    });

    it("invalidate drops one user's answer", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      authorizer.invalidate("room:abc", "user-1");
      await authorizer.mayRead("room:abc", "user-1", 1001);

      expect(mayRead).toHaveBeenCalledTimes(2);
    });

    it("invalidate without a user drops the whole topic", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-2", 1000);
      authorizer.invalidate("room:abc");
      await authorizer.mayRead("room:abc", "user-1", 1001);
      await authorizer.mayRead("room:abc", "user-2", 1001);

      expect(mayRead).toHaveBeenCalledTimes(4);
    });

    it("invalidateUser drops every answer for that user only", async () => {
      const mayRead = jest.fn().mockResolvedValue(true);
      authorizer.register("room", resolver(mayRead));

      await authorizer.mayRead("room:abc", "user-1", 1000);
      await authorizer.mayRead("room:xyz", "user-1", 1000);
      await authorizer.mayRead("room:abc", "user-11", 1000);
      authorizer.invalidateUser("user-1");
      await authorizer.mayRead("room:abc", "user-1", 1001);
      await authorizer.mayRead("room:xyz", "user-1", 1001);
      await authorizer.mayRead("room:abc", "user-11", 1001);

      // user-1 is asked again for both topics; user-11 (a suffix match) is not.
      expect(mayRead).toHaveBeenCalledTimes(5);
    });
  });
});
