import { EventType, type MatrixClient, type Room } from "matrix-js-sdk";
import { isSafeImageType, uploadFile } from "./media";

export class SettingsError extends Error {}

export interface RoomSettings {
  name: string;
  topic: string;
  avatar: string | null;
  encrypted: boolean;
}

/** What the room's settings are now. */
export function currentSettings(room: Room): RoomSettings {
  const state = room.currentState;
  const text = (type: string, key: string) => {
    const v = state.getStateEvents(type, "")?.getContent()?.[key];
    return typeof v === "string" ? v : "";
  };
  return {
    name: text(EventType.RoomName, "name"),
    topic: text(EventType.RoomTopic, "topic"),
    avatar: text(EventType.RoomAvatar, "url") || null,
    encrypted: room.hasEncryptionStateEvent(),
  };
}

/** Which settings you may change here (your power level against the room's). */
export function settingsPermissions(client: MatrixClient, room: Room) {
  const may = (type: string) => room.currentState.mayClientSendStateEvent(type, client);
  return {
    name: may(EventType.RoomName),
    topic: may(EventType.RoomTopic),
    avatar: may(EventType.RoomAvatar),
    encryption: may(EventType.RoomEncryption),
  };
}

export const MAX_NAME = 255;
export const MAX_TOPIC = 1000;

/**
 * Save the name and topic, sending only what changed (and only what you
 * may change). Returns what was sent.
 */
export async function saveNameAndTopic(
  client: MatrixClient,
  room: Room,
  next: { name: string; topic: string },
): Promise<("name" | "topic")[]> {
  const now = currentSettings(room);
  const may = settingsPermissions(client, room);
  const name = next.name.trim();
  const topic = next.topic.trim();
  if (name.length > MAX_NAME) throw new SettingsError(`Names can be at most ${MAX_NAME} characters.`);
  if (topic.length > MAX_TOPIC) throw new SettingsError(`Topics can be at most ${MAX_TOPIC} characters.`);
  const sent: ("name" | "topic")[] = [];
  if (name !== now.name) {
    if (!may.name) throw new SettingsError("You can't change this room's name.");
    await client.sendStateEvent(room.roomId, EventType.RoomName, { name }, "");
    sent.push("name");
  }
  if (topic !== now.topic) {
    if (!may.topic) throw new SettingsError("You can't change this room's topic.");
    await client.sendStateEvent(room.roomId, EventType.RoomTopic, { topic }, "");
    sent.push("topic");
  }
  return sent;
}

export const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

/**
 * Upload `file` and make it the room's picture. Room state is readable by
 * anyone who can see the room, so the picture is not encrypted, as in Element.
 */
export async function setRoomAvatar(client: MatrixClient, room: Room, file: File): Promise<void> {
  if (!settingsPermissions(client, room).avatar) throw new SettingsError("You can't change this room's picture.");
  if (!isSafeImageType(file.type)) throw new SettingsError("Pick a PNG, JPEG, GIF, WebP, AVIF or BMP image.");
  if (file.size > MAX_AVATAR_BYTES) throw new SettingsError("Pick an image of 10 MB or less.");
  const url = await uploadFile(client, file);
  await client.sendStateEvent(room.roomId, EventType.RoomAvatar, { url, info: { mimetype: file.type, size: file.size } }, "");
}

/** Remove the room's picture. */
export async function removeRoomAvatar(client: MatrixClient, room: Room): Promise<void> {
  if (!settingsPermissions(client, room).avatar) throw new SettingsError("You can't change this room's picture.");
  await client.sendStateEvent(room.roomId, EventType.RoomAvatar, {}, "");
}

/** Turn on end-to-end encryption. It can't be turned off again. */
export async function enableEncryption(client: MatrixClient, room: Room): Promise<void> {
  if (room.hasEncryptionStateEvent()) return;
  if (!settingsPermissions(client, room).encryption) throw new SettingsError("You can't turn on encryption here.");
  await client.sendStateEvent(room.roomId, EventType.RoomEncryption, { algorithm: "m.megolm.v1.aes-sha2" }, "");
}
