import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UuidParam } from "@nexusofconstructs/http";
import type { Room } from "@prisma/client";
import {
  CurrentIdentity,
  ForwardedIdentityGuard,
  type Identity,
} from "@nexusofconstructs/authz";
import { PageQueryDto } from "../common/page.dto";
import { RoomsService } from "./rooms.service";
import { MessagesService } from "./messages.service";
import { CreateRoomDto } from "./dto/create-room.dto";
import { OpenDmDto } from "./dto/open-dm.dto";
import { RenameRoomDto } from "./dto/rename-room.dto";
import { CreateMessageDto } from "./dto/create-message.dto";
import { UpdateMessageDto } from "./dto/update-message.dto";
import { MarkReadDto } from "./dto/mark-read.dto";
import { AddMemberDto } from "./dto/add-member.dto";
import { UpdateMemberDto } from "./dto/update-member.dto";
import { QueryMessagesDto } from "./dto/query-messages.dto";

/**
 * Traefik strips the whole `/api/chat` prefix, so rooms mount at `/rooms`.
 * Room ids are UUIDs, and the `:id` routes are constrained to a UUID shape so a
 * sibling literal segment can never be captured as an id regardless of
 * controller registration order.
 */
const ID = ":id";
const MESSAGE_ID = ":messageId";

@Controller("rooms")
@UseGuards(ForwardedIdentityGuard)
export class ChatController {
  constructor(
    private readonly rooms: RoomsService,
    private readonly messages: MessagesService,
  ) {}

  /** How many faces the list shows before the rest become a count. */
  private static readonly FACEPILE = 5;

  /**
   * Rooms as the API renders them: the row plus unread, a member count and the
   * first few faces.
   *
   * Shared by the list and the single-room read so the two cannot drift — a
   * caller opening one room needs the same unread count it saw in the list.
   */
  private async decorate(rooms: Room[], userId: string) {
    const [unread, rosters] = await Promise.all([
      this.messages.unreadCounts(
        rooms.map((r) => r.id),
        userId,
      ),
      this.rooms.rosters(rooms, ChatController.FACEPILE),
    ]);

    return rooms.map((room) => {
      const roster = rosters.get(room.id);
      return {
        ...room,
        unread: unread[room.id] ?? 0,
        memberCount: roster?.count ?? 0,
        // Only the handful the facepile can draw; memberCount carries the rest,
        // so a hundred-member room does not ship a hundred names per row.
        members: roster?.members ?? [],
      };
    });
  }

  @Get()
  async list(
    @CurrentIdentity() identity: Identity,
    @Query() query: PageQueryDto,
  ) {
    const page = await this.rooms.list(identity.userId, query);
    return {
      items: await this.decorate(page.items, identity.userId),
      nextCursor: page.nextCursor,
    };
  }

  @Post()
  createGroup(
    @CurrentIdentity() identity: Identity,
    @Body() dto: CreateRoomDto,
  ) {
    return this.rooms.createGroup(identity.userId, dto);
  }

  /** Declared before `:id` so "dm" is never captured as a room id. */
  @Post("dm")
  openDm(@CurrentIdentity() identity: Identity, @Body() dto: OpenDmDto) {
    return this.rooms.openDm(identity.userId, dto.userId);
  }

  @Get(ID)
  async get(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
  ) {
    const room = await this.rooms.get(id, identity.userId);
    const [decorated] = await this.decorate([room], identity.userId);
    return decorated;
  }

  @Patch(ID)
  rename(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Body() dto: RenameRoomDto,
  ) {
    return this.rooms.rename(id, identity.userId, dto.title);
  }

  @Get(`${ID}/members`)
  members(@CurrentIdentity() identity: Identity, @UuidParam("id") id: string) {
    return this.rooms.members(id, identity.userId);
  }

  @Post(`${ID}/members`)
  @HttpCode(204)
  addMember(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Body() dto: AddMemberDto,
  ) {
    return this.rooms.addMember(
      id,
      identity.userId,
      dto.username,
      dto.canInvite ?? false,
    );
  }

  @Patch(`${ID}/members/:userId`)
  @HttpCode(204)
  updateMember(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Param("userId") userId: string,
    @Body() dto: UpdateMemberDto,
  ) {
    return this.rooms.setMemberAccess(
      id,
      identity.userId,
      userId,
      dto.canInvite,
    );
  }

  @Delete(`${ID}/members/:userId`)
  @HttpCode(204)
  removeMember(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Param("userId") userId: string,
  ) {
    return this.rooms.removeMember(id, identity.userId, userId);
  }

  @Get(`${ID}/messages`)
  listMessages(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Query() query: QueryMessagesDto,
  ) {
    return this.messages.list(id, identity.userId, query);
  }

  @Post(`${ID}/messages`)
  send(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Body() dto: CreateMessageDto,
  ) {
    return this.messages.create(id, identity.userId, dto);
  }

  @Patch(`${ID}/messages/${MESSAGE_ID}`)
  edit(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @UuidParam("messageId") messageId: string,
    @Body() dto: UpdateMessageDto,
  ) {
    return this.messages.update(id, messageId, identity.userId, dto.body);
  }

  @Delete(`${ID}/messages/${MESSAGE_ID}`)
  @HttpCode(204)
  remove(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @UuidParam("messageId") messageId: string,
  ) {
    return this.messages.remove(id, messageId, identity.userId);
  }

  @Post(`${ID}/read`)
  @HttpCode(204)
  markRead(
    @CurrentIdentity() identity: Identity,
    @UuidParam("id") id: string,
    @Body() dto: MarkReadDto,
  ) {
    return this.messages.markRead(id, identity.userId, dto.messageId);
  }
}
