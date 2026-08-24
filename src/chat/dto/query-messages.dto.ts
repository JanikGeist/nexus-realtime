import { Type } from "class-transformer";
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from "class-validator";

export class QueryMessagesDto {
  /**
   * Page backwards from this seq, exclusive. A string rather than a number
   * because seq is a BigInt and JSON has no such thing.
   */
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,19}$/, { message: "before must be a positive integer" })
  before?: string;

  /** Forward gap-fill after a reconnect the replay buffer could not cover. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{1,19}$/, { message: "after must be a positive integer" })
  after?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
