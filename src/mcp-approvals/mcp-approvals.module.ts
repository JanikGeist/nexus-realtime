import { Module } from "@nestjs/common";
import { RealtimeModule } from "../realtime/realtime.module";
import { McpApprovalsTopicResolver } from "./mcp-approvals-topic.resolver";

/** The AI approvals tenant: only registers who may read its topic; nexus-mcp publishes. */
@Module({
  imports: [RealtimeModule],
  providers: [McpApprovalsTopicResolver],
})
export class McpApprovalsModule {}
