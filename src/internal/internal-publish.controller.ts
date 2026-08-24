import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from "@nestjs/common";
import { DelegationGuard } from "../authz/delegation.guard";
import { RealtimeService } from "../realtime/realtime.service";
import { PublishDto } from "./dto/publish.dto";

/**
 * Service-to-service only — never routed through Traefik (there is no rule for
 * /internal/*, same as nexus-notifications and nexus-sharing). Callers reach
 * http://nexus-realtime:3000 directly on nexus-net, and are authenticated by
 * DelegationGuard's HMAC token rather than a browser session.
 *
 * This is the whole publisher-facing surface of the hub: any service that wants
 * its users to see something happen sends it here.
 */
@Controller("internal/publish")
@UseGuards(DelegationGuard)
export class InternalPublishController {
  constructor(private readonly realtime: RealtimeService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  publish(@Body() dto: PublishDto): { accepted: true } {
    this.realtime.publish(dto.topic, {
      type: dto.type,
      actorUserId: dto.actorUserId ?? null,
      ...(dto.data ?? {}),
    });
    return { accepted: true };
  }
}
