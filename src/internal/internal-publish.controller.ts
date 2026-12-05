import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  ServiceTokenGuard,
  type DelegatedRequest,
} from "@nexusofconstructs/authz";
import { RealtimeService } from "../realtime/realtime.service";
import { PublishDto } from "./dto/publish.dto";
import { assertMayPublish } from "./publish-policy";

/**
 * Service-to-service only — never routed through Traefik (there is no rule for
 * /internal/*, same as nexus-notifications and nexus-sharing). Callers reach
 * http://nexus-realtime:3000 directly on nexus-edge, and are authenticated by
 * their own Keycloak token (ServiceTokenGuard) rather than a browser session.
 *
 * This is the whole publisher-facing surface of the hub: any service that wants
 * its users to see something happen sends it here, into the topic types it owns
 * (see publish-policy).
 */
@Controller("internal/publish")
@UseGuards(ServiceTokenGuard)
export class InternalPublishController {
  constructor(private readonly realtime: RealtimeService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  publish(
    @Req() req: DelegatedRequest,
    @Body() dto: PublishDto,
  ): { accepted: true } {
    assertMayPublish(req.delegation.caller, dto.topic);
    // The envelope goes last, so a `type` or `actorUserId` inside `data` can't
    // pass itself off as a different event or a different actor. The actor is
    // the user a caller exchanged a token for (its `sub`); null on the caller's
    // own token, i.e. for events no person triggered.
    this.realtime.publish(dto.topic, {
      ...(dto.data ?? {}),
      type: dto.type,
      actorUserId: req.delegation.userId ?? null,
    });
    return { accepted: true };
  }
}
