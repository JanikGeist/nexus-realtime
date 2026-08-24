import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma/prisma.module";
import { AuthzModule } from "./authz/authz.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { ChatModule } from "./chat/chat.module";
import { HealthController } from "./health/health.controller";

@Module({
  imports: [PrismaModule, AuthzModule, RealtimeModule, ChatModule],
  controllers: [HealthController],
})
export class AppModule {}
