import { Injectable, OnModuleInit } from "@nestjs/common";
import {
  TopicAuthorizer,
  type TopicResolver,
} from "../realtime/topic-authorizer";

/** nexus-mcp publishes a user's AI approval events on `mcp-approvals:<their sub>`. */
export const MCP_APPROVALS_TOPIC_TYPE = "mcp-approvals";

/**
 * Teaches the hub what an `mcp-approvals:` topic is: the stream of one user's
 * pending AI approvals (the live banner of the web app). Nobody but that user
 * may read it, so the resource id must be the subscriber's own sub.
 */
@Injectable()
export class McpApprovalsTopicResolver implements TopicResolver, OnModuleInit {
  constructor(private readonly authorizer: TopicAuthorizer) {}

  onModuleInit(): void {
    this.authorizer.register(MCP_APPROVALS_TOPIC_TYPE, this);
  }

  async mayRead(resourceId: string, userId: string): Promise<boolean> {
    return resourceId === userId;
  }
}
