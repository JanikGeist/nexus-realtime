import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { DelegationGuard } from "../authz/delegation.guard";
import { RoomsService } from "../chat/rooms.service";
import { OpenRoomDto } from "./dto/open-room.dto";

/**
 * Lets another service open a chat room for one of its resources.
 *
 * Called once, when the resource is created. There is deliberately no
 * add-member or remove-member counterpart: a linked room's roster IS its source
 * resource's roster, read live from nexus-sharing, so a caller that grants
 * someone access to the trip has already granted them the chat — and one that
 * revokes it has already taken the chat away. Every sync endpoint this could
 * have had would be a chance for the two to disagree.
 */
@Controller("internal/rooms")
@UseGuards(DelegationGuard)
export class InternalRoomsController {
  constructor(private readonly rooms: RoomsService) {}

  @Post()
  open(@Body() dto: OpenRoomDto) {
    return this.rooms.openLinked(
      dto.sourceType,
      dto.sourceId,
      dto.title ?? null,
      dto.createdBy,
    );
  }
}
