import { IsOptional, IsString, IsUUID, MaxLength } from "class-validator";

export class OpenRoomDto {
  /** The resource type in the calling service, e.g. "trip". */
  @IsString()
  @MaxLength(50)
  sourceType!: string;

  @IsUUID()
  sourceId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  title?: string;

  /** Whoever owns the source resource — used as the room's creator of record. */
  @IsUUID()
  createdBy!: string;
}
