import { EventType, HistoryVisibility, type MatrixClient, type Room } from "matrix-js-sdk";
import { cleanPhoto } from "./cleanPhoto";
import { NotFresh, isFresh } from "./freshness";
import { isSafeImageType, uploadFile } from "./media";

export class SettingsError extends Error {}

export interface RoomSettings {
  name: string;
  topic: string;
  avatar: string | null;
  encrypted: boolean;
  /** Who can read what was sent before they joined. Without the event, "shared", as the spec has it. */
  history: HistoryVisibility;
}

const isVisibility = (v: string): v is HistoryVisibility => (Object.values(HistoryVisibility) as string[]).includes(v);

/**
 * Whether inviting someone hands them the keys to earlier encrypted
 * messages: the SDK does, wherever the room lets new members read them.
 */
export function inviteSharesHistory(room: Room): boolean {
  const { encrypted, history } = currentSettings(room);
  return encrypted && (history === HistoryVisibility.Shared || history === HistoryVisibility.WorldReadable);
}

/** What the room's settings are now. */
export function currentSettings(room: Room): RoomSettings {
  const state = room.currentState;
  const text = (type: string, key: string) => {
    const v = state.getStateEvents(type, "")?.getContent()?.[key];
    return typeof v === "string" ? v : "";
  };
  const history = text(EventType.RoomHistoryVisibility, "history_visibility");
  return {
    name: text(EventType.RoomName, "name"),
    topic: text(EventType.RoomTopic, "topic"),
    avatar: text(EventType.RoomAvatar, "url") || null,
    encrypted: room.hasEncryptionStateEvent(),
    history: isVisibility(history) ? history : HistoryVisibility.Shared,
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
    history: may(EventType.RoomHistoryVisibility),
  };
}

export const MAX_NAME = 255;
export const MAX_TOPIC = 1000;

/**
 * Save the fields the person edited (others are left as they are), sending
 * only those that differ from the room's. Every check (length, permission)
 * runs for all of them before the first is sent, and permission is checked
 * again before each send. Returns what was sent.
 */
export async function saveNameAndTopic(
  client: MatrixClient,
  room: Room,
  edits: { name?: string; topic?: string },
): Promise<("name" | "topic")[]> {
  const now = currentSettings(room);
  const changes: (
    | { field: "name"; type: EventType.RoomName; content: { name: string } }
    | { field: "topic"; type: EventType.RoomTopic; content: { topic: string } }
  )[] = [];
  if (edits.name !== undefined) {
    const name = edits.name.trim();
    if (name.length > MAX_NAME) throw new SettingsError(`Names can be at most ${MAX_NAME} characters.`);
    if (name !== now.name) changes.push({ field: "name", type: EventType.RoomName, content: { name } });
  }
  if (edits.topic !== undefined) {
    const topic = edits.topic.trim();
    if (topic.length > MAX_TOPIC) throw new SettingsError(`Topics can be at most ${MAX_TOPIC} characters.`);
    if (topic !== now.topic) changes.push({ field: "topic", type: EventType.RoomTopic, content: { topic } });
  }
  const refused = (field: "name" | "topic") => new SettingsError(`You can't change this room's ${field}.`);
  const may = settingsPermissions(client, room);
  for (const c of changes) if (!may[c.field]) throw refused(c.field);
  const sent: ("name" | "topic")[] = [];
  for (const c of changes) {
    // Power can change while an earlier send is under way.
    if (!settingsPermissions(client, room)[c.field]) {
      throw new SettingsError(
        sent.length ? `Saved the ${sent.join(" and ")}, but you can no longer change the ${c.field}.` : refused(c.field).message,
      );
    }
    if (c.field === "name") await client.sendStateEvent(room.roomId, c.type, c.content, "");
    else await client.sendStateEvent(room.roomId, c.type, c.content, "");
    sent.push(c.field);
  }
  return sent;
}

export const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

/** A picture for all to see, without where it was taken and the like. */
export async function cleanAvatar(file: File): Promise<File> {
  const cleaned = await cleanPhoto(file);
  if (cleaned.mayTell) throw new SettingsError("This picture may say where it was taken, and Aether can't remove that from it. Try it as a PNG or JPEG.");
  // One that was HDR isn't any more: it's only ever shown as a small copy the server makes, which isn't either.
  return cleaned.file;
}

/**
 * Upload `file` and make it the room's picture. Room state is readable by
 * anyone who can see the room, so the picture is not encrypted, as in Element.
 */
export async function setRoomAvatar(client: MatrixClient, room: Room, file: File): Promise<void> {
  if (!settingsPermissions(client, room).avatar) throw new SettingsError("You can't change this room's picture.");
  if (!isSafeImageType(file.type)) throw new SettingsError("Pick a PNG, JPEG, GIF, WebP, AVIF or BMP image.");
  if (file.size > MAX_AVATAR_BYTES) throw new SettingsError("Pick an image of 10 MB or less.");
  if (!isFresh(client, room.roomId)) throw new SettingsError(new NotFresh().message);
  file = await cleanAvatar(file);
  // Again, right before uploading: either may have changed meanwhile.
  if (!settingsPermissions(client, room).avatar) throw new SettingsError("You can no longer change this room's picture.");
  // An upload doesn't say which room it's for, so it isn't refused by itself.
  if (!isFresh(client, room.roomId)) throw new SettingsError(new NotFresh().message);
  const url = await uploadFile(client, file);
  if (!settingsPermissions(client, room).avatar) throw new SettingsError("You can no longer change this room's picture.");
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

/** Change who can read earlier messages. It holds for messages sent from then on. */
export async function setHistoryVisibility(client: MatrixClient, room: Room, history: HistoryVisibility): Promise<void> {
  if (!settingsPermissions(client, room).history) throw new SettingsError("You can't change who reads earlier messages here.");
  await client.sendStateEvent(room.roomId, EventType.RoomHistoryVisibility, { history_visibility: history }, "");
}
