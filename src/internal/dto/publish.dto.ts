import {
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from "class-validator";

const TOPIC = /^[a-z][a-z0-9_-]{0,49}:[A-Za-z0-9_-]{1,64}$/;

export class PublishDto {
  @IsString()
  @MaxLength(120)
  @Matches(TOPIC, { message: "topic must be <resourceType>:<resourceId>" })
  topic!: string;

  @IsString()
  @MaxLength(64)
  type!: string;

  /**
   * Ids, not rows. Subscribers re-fetch, which keeps whatever per-viewer shaping
   * the publisher's own read endpoints do correct without this hub having to
   * understand any of it.
   */
  @IsOptional()
  @IsObject()
  data?: Record<string, unknown>;
}
