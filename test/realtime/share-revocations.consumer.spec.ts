import type {
  ConsumerDefinition,
  MessageConsumers,
  ReceivedMessage,
} from "@nexusofconstructs/messaging";
import { PoisonMessageError } from "@nexusofconstructs/messaging";
import type { RealtimeService } from "../../src/realtime/realtime.service";
import {
  ShareRevocationsConsumer,
  toShareRevoked,
  type ShareRevoked,
} from "../../src/realtime/share-revocations.consumer";

const EVENT: ShareRevoked = {
  shareId: "share-1",
  resourceType: "trip",
  resourceId: "trip-1",
  ownerUserId: "owner-1",
  userId: "user-1",
};

async function setup() {
  let definition: ConsumerDefinition<ShareRevoked> | undefined;
  const consumers = {
    register: jest.fn(async (d: ConsumerDefinition<ShareRevoked>) => {
      definition = d;
    }),
  } as unknown as MessageConsumers;
  const realtime = { reauthorizeUser: jest.fn().mockResolvedValue(1) };
  await new ShareRevocationsConsumer(
    consumers,
    realtime as unknown as RealtimeService,
  ).onModuleInit();
  return { definition: definition!, realtime };
}

describe("ShareRevocationsConsumer", () => {
  it("consumes sharing.share.revoked on realtime.sharing-grants", async () => {
    const { definition } = await setup();
    expect(definition.purpose).toBe("sharing-grants");
    expect(definition.bindings).toEqual([
      { exchange: "nexus.events", routingKey: "sharing.share.revoked" },
    ]);
  });

  it("re-checks the user's open streams at once", async () => {
    const { definition, realtime } = await setup();

    await definition.handle({ data: EVENT } as ReceivedMessage<ShareRevoked>);

    expect(realtime.reauthorizeUser).toHaveBeenCalledWith("user-1");
  });

  it("keeps only the known fields", () => {
    expect(toShareRevoked({ ...EVENT, extra: "x" })).toEqual(EVENT);
  });

  it.each([
    ["no data", null],
    ["a missing user", { ...EVENT, userId: "" }],
  ])("parks an event with %s", (_, data) => {
    expect(() => toShareRevoked(data)).toThrow(PoisonMessageError);
  });
});
