import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma/prisma.module";
import { PrismaService } from "./prisma/prisma.service";
import { AuthzModule } from "@janikgeist/nexus-authz";
import {
  MessagingModule,
  prismaOutboxStore,
} from "@janikgeist/nexus-messaging";
import type { Prisma } from "@prisma/client";
import { RealtimeModule } from "./realtime/realtime.module";
import { ChatModule } from "./chat/chat.module";
import { HealthController } from "./health/health.controller";

@Module({
  imports: [
    PrismaModule,
    AuthzModule.forRoot({ serviceName: "nexus-realtime" }),
    MessagingModule.forRoot({
      serviceName: "realtime",
      outbox: {
        inject: [PrismaService],
        useFactory: (prisma: PrismaService) =>
          prismaOutboxStore<Prisma.TransactionClient>(
            (tx) => (tx ?? prisma).outboxMessage,
          ),
      },
    }),
    RealtimeModule,
    ChatModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
