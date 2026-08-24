import { IsUUID } from "class-validator";

export class OpenDmDto {
  /** The other person's Keycloak sub. */
  @IsUUID()
  userId!: string;
}
