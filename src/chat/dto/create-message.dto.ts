import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from "class-validator";

export class CreateMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(8000)
  body!: string;

  /** One level only — replying to a reply still points at a message. */
  @IsOptional()
  @IsUUID()
  replyToId?: string;
}
