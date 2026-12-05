import { HttpException } from "@nestjs/common";
import type { ServiceTokenClient } from "@nexusofconstructs/authz";
import { fakeServiceTokens } from "@nexusofconstructs/authz/testing";
import { SharingClient } from "../../src/sharing/sharing.client";

describe("SharingClient errors", () => {
  const tokens: ServiceTokenClient = fakeServiceTokens();
  let client: SharingClient;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    client = new SharingClient(tokens);
    fetchMock = jest.spyOn(globalThis, "fetch");
  });

  afterEach(() => fetchMock.mockRestore());

  const grant = () =>
    client
      .grant({
        resourceType: "room",
        resourceId: "r-1",
        ownerUserId: "u-1",
        granteeUsername: "nobody",
      })
      .catch((e: unknown) => e);

  it("passes a Problem Details detail through with its status", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          type: "about:blank",
          title: "Not Found",
          status: 404,
          detail: 'User "nobody" not found',
        }),
        {
          status: 404,
          headers: { "Content-Type": "application/problem+json" },
        },
      ),
    );

    const err = (await grant()) as HttpException;

    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(404);
    expect(err.message).toBe('User "nobody" not found');
  });

  it("still reads the legacy message of an older nexus-sharing", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          statusCode: 400,
          message: ["resourceType must be one of …", "resourceId is bad"],
        }),
        { status: 400 },
      ),
    );

    const err = (await grant()) as HttpException;

    expect(err.getStatus()).toBe(400);
    expect(err.message).toBe(
      "resourceType must be one of …, resourceId is bad",
    );
  });

  it("falls back to a generic message for a body without one", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 409 }));

    const err = (await grant()) as HttpException;

    expect(err.getStatus()).toBe(409);
    expect(err.message).toBe("Request rejected by nexus-sharing");
  });

  it("does not pass a 5xx body on to the caller", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: "db down" }), { status: 503 }),
    );

    const err = await grant();

    expect(err).not.toBeInstanceOf(HttpException);
    expect((err as Error).message).toMatch(/^nexus-sharing responded 503/);
  });
});

describe("SharingClient owner of record", () => {
  const tokens = fakeServiceTokens();

  it("registers a room's owner over PUT /internal/resources/owner", async () => {
    const fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    await new SharingClient(tokens).setResourceOwner("room", "r-1", "u-1");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/internal\/resources\/owner$/);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      resourceType: "room",
      resourceId: "r-1",
      ownerUserId: "u-1",
    });
    // This service's own statement, with its own token (TKT-125).
    expect(tokens.audienceOf(init.headers)).toBe("nexus-sharing");
    expect(tokens.userTokenOf(init.headers)).toBeUndefined();
    fetchMock.mockRestore();
  });
});

describe("SharingClient.rosters", () => {
  const tokens: ServiceTokenClient = fakeServiceTokens();
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, "fetch");
  });

  afterEach(() => fetchMock.mockRestore());

  it("asks for every resource in one POST and returns the items", async () => {
    const items = [
      { resourceType: "room", resourceId: "r-1", memberCount: 0, members: [] },
    ];
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ items, nextCursor: null }), {
        status: 200,
      }),
    );

    const out = await new SharingClient(tokens).rosters(
      [{ resourceType: "room", resourceId: "r-1" }],
      5,
    );

    expect(out).toEqual(items);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/internal\/shares\/rosters$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      resources: [{ resourceType: "room", resourceId: "r-1" }],
      firstMembers: 5,
    });
  });

  it("makes no call for no resources", async () => {
    await expect(new SharingClient(tokens).rosters([], 5)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
