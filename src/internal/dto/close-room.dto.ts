import { IsString, IsUUID, MaxLength } from "class-validator";

/** Identifies a linked room by the resource it belongs to, never by room id. */
export class CloseRoomDto {
  @IsString()
  @MaxLength(50)
  sourceType!: string;

  @IsUUID()
  sourceId!: string;
}
