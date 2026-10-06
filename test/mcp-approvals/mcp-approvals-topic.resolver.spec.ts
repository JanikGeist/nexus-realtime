import { TopicAuthorizer } from "../../src/realtime/topic-authorizer";
import {
  MCP_APPROVALS_TOPIC_TYPE,
  McpApprovalsTopicResolver,
} from "../../src/mcp-approvals/mcp-approvals-topic.resolver";

const ALICE = "6e70dad8-9e18-4bc5-86bb-6de263267a28";
const BOB = "cd816a5e-d519-4009-b111-ae5893144cf4";

describe("McpApprovalsTopicResolver", () => {
  let authorizer: TopicAuthorizer;

  beforeEach(() => {
    authorizer = new TopicAuthorizer();
    new McpApprovalsTopicResolver(authorizer).onModuleInit();
  });

  it("lets a user read only their own approvals topic", async () => {
    await expect(
      authorizer.mayRead(`${MCP_APPROVALS_TOPIC_TYPE}:${ALICE}`, ALICE),
    ).resolves.toBe(true);
    await expect(
      authorizer.mayRead(`${MCP_APPROVALS_TOPIC_TYPE}:${ALICE}`, BOB),
    ).resolves.toBe(false);
  });
});
