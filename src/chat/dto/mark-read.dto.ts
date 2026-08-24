import { IsUUID } from "class-validator";

export class MarkReadDto {
  /** The newest message this viewer has seen. */
  @IsUUID()
  messageId!: string;
}
