import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import { AuthzModule } from "@nexusofconstructs/authz";
import {
  MessagingModule,
  prismaIdempotencyStore,
  prismaOutboxStore,
} from "@nexusofconstructs/messaging";
import type { Prisma } from "@prisma/client";
import { RealtimeModule } from "./realtime/realtime.module";
import { ChatModule } from "./chat/chat.module";
import { HealthController } from "./health/health.controller";

import { McpApprovalsModule } from "./mcp-approvals/mcp-approvals.module";
import { NotificationsFeedModule } from "./notifications-feed/notifications-feed.module";
@Module({
  imports: [
    PrismaModule,
    AuthzModule.forRoot({ serviceName: "nexus-realtime", callsServices: true }),
    MessagingModule.forRoot({
      serviceName: "realtime",
      outbox: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaOutboxStore<Prisma.TransactionClient>(prisma),
      },
      idempotency: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaIdempotencyStore<Prisma.TransactionClient>(prisma),
      },
    }),
    RealtimeModule,
    ChatModule,
    McpApprovalsModule,
    NotificationsFeedModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
