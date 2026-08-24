import { IsIn, IsString, IsUUID, Matches, MaxLength } from "class-validator";
import type { PresenceView } from "../presence.registry";

const TOPIC = /^[a-z][a-z0-9_-]{0,49}:[A-Za-z0-9_-]{1,64}$/;

export class UpdatePresenceDto {
  @IsUUID("4")
  connectionId!: string;

  @IsString()
  @MaxLength(120)
  @Matches(TOPIC, { message: "topic must be <resourceType>:<resourceId>" })
  topic!: string;

  /**
   * Omitted on a plain heartbeat. `composing` is what renders "is typing…",
   * which is why typing needs no channel of its own.
   */
  @IsIn(["viewing", "composing", "away"])
  view!: "viewing" | "composing" | "away";
}

export function toPresenceView(view: UpdatePresenceDto["view"]): PresenceView {
  return { kind: view };
}
