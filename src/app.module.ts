import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import { AuthzModule } from "@janikgeist/nexus-authz";
import {
  MessagingModule,
  prismaIdempotencyStore,
  prismaOutboxStore,
} from "@janikgeist/nexus-messaging";
import type { Prisma } from "@prisma/client";
import { RealtimeModule } from "./realtime/realtime.module";
import { ChatModule } from "./chat/chat.module";
import { HealthController } from "./health/health.controller";

import { McpApprovalsModule } from "./mcp-approvals/mcp-approvals.module";
@Module({
  imports: [
    PrismaModule,
    AuthzModule.forRoot({ serviceName: "nexus-realtime", callsServices: true }),
    MessagingModule.forRoot({
      serviceName: "realtime",
      outbox: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaOutboxStore<Prisma.TransactionClient>(
            (tx) => (tx ?? prisma).outboxMessage,
          ),
      },
      idempotency: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaIdempotencyStore(() => prisma.processedMessage),
      },
    }),
    RealtimeModule,
    ChatModule,
    McpApprovalsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
