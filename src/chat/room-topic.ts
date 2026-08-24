import { makeTopic, type Topic } from "../realtime/events";

/** The resource type chat claims on the hub. */
export const ROOM_TOPIC_TYPE = "room";

export function roomTopic(roomId: string): Topic {
  return makeTopic(ROOM_TOPIC_TYPE, roomId);
}
