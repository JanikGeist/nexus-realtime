import { TopicAuthorizer } from "../../src/realtime/topic-authorizer";
import {
  NOTIFICATIONS_TOPIC_TYPE,
  NotificationsTopicResolver,
} from "../../src/notifications-feed/notifications-topic.resolver";

const ALICE = "6e70dad8-9e18-4bc5-86bb-6de263267a28";
const BOB = "cd816a5e-d519-4009-b111-ae5893144cf4";

describe("NotificationsTopicResolver", () => {
  let authorizer: TopicAuthorizer;

  beforeEach(() => {
    authorizer = new TopicAuthorizer();
    new NotificationsTopicResolver(authorizer).onModuleInit();
  });

  it("lets a user read only their own notifications topic", async () => {
    await expect(
      authorizer.mayRead(`${NOTIFICATIONS_TOPIC_TYPE}:${ALICE}`, ALICE),
    ).resolves.toBe(true);
    await expect(
      authorizer.mayRead(`${NOTIFICATIONS_TOPIC_TYPE}:${ALICE}`, BOB),
    ).resolves.toBe(false);
  });

  it("refuses a malformed topic", async () => {
    await expect(
      authorizer.mayRead(`${NOTIFICATIONS_TOPIC_TYPE}:`, ALICE),
    ).resolves.toBe(false);
    await expect(
      authorizer.mayRead(`${NOTIFICATIONS_TOPIC_TYPE}:*`, ALICE),
    ).resolves.toBe(false);
  });
});
