import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import { DelegatedUserId, DelegationGuard } from "@janikgeist/nexus-authz";
import { RoomsService } from "../chat/rooms.service";
import { OpenRoomDto } from "./dto/open-room.dto";
import { CloseRoomDto } from "./dto/close-room.dto";

/**
 * Lets another service open a chat room for one of its resources.
 *
 * Called when the resource is created, and again whenever its title or owner
 * changes — the open is a re-assertion, not just a create. There is
 * deliberately no add-member or remove-member counterpart: a linked room's
 * roster IS its source resource's roster, read live from nexus-sharing, so a
 * caller that grants someone access to the trip has already granted them the
 * chat, and one that revokes it has already taken the chat away. Every sync
 * endpoint this could have had would be a chance for the two to disagree.
 *
 * The delete is the exception, and only because it is not a roster change this
 * service could ever read: a source resource that no longer exists cannot be
 * asked who belongs to it.
 */
@Controller("internal/rooms")
@UseGuards(DelegationGuard)
export class InternalRoomsController {
  constructor(private readonly rooms: RoomsService) {}

  /** The room's creator of record is the token's `sub`: the source's owner. */
  @Post()
  open(@DelegatedUserId() createdBy: string, @Body() dto: OpenRoomDto) {
    if (!isUUID(createdBy)) {
      throw new BadRequestException("The token's sub is not a user id");
    }
    return this.rooms.openLinked(
      dto.sourceType,
      dto.sourceId,
      dto.title ?? null,
      createdBy,
    );
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  close(@Body() dto: CloseRoomDto): Promise<void> {
    return this.rooms.deleteLinked(dto.sourceType, dto.sourceId);
  }
}
