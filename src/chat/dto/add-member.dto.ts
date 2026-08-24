import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from "class-validator";

export class AddMemberDto {
  /** Who to invite, by username — what a person actually knows about someone. */
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  username!: string;

  /** Whether they may invite others in turn. */
  @IsOptional()
  @IsBoolean()
  canInvite?: boolean;
}
