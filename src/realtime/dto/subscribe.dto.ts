import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from "class-validator";

/** `<resourceType>:<resourceId>` — see parseTopic. */
const TOPIC = /^[a-z][a-z0-9_-]{0,49}:[A-Za-z0-9_-]{1,64}$/;

export class SubscribeDto {
  @IsUUID("4")
  connectionId!: string;

  /**
   * Capped because one request should not be able to make the hub perform an
   * unbounded number of membership lookups.
   */
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(120, { each: true })
  @Matches(TOPIC, {
    each: true,
    message: "each topic must be <resourceType>:<resourceId>",
  })
  topics!: string[];
}
