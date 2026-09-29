import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma/prisma.module";
import { AuthzModule } from "@janikgeist/nexus-authz";
import { RealtimeModule } from "./realtime/realtime.module";
import { ChatModule } from "./chat/chat.module";
import { HealthController } from "./health/health.controller";

@Module({
  imports: [
    PrismaModule,
    AuthzModule.forRoot({ serviceName: "nexus-realtime" }),
    RealtimeModule,
    ChatModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
