import { EventType, KnownMembership, Preset, type MatrixClient } from "matrix-js-sdk";

// Starting conversations: a direct message, a new room, or joining one by
// its address. Everything a person types is checked before any request.

const USER_ID = /^@[^:\s]+:[^\s/]+$/;
const ROOM_ALIAS = /^#[^:\s]+:[^\s/]+$/;
const ROOM_ID = /^![^:\s]+(:[^\s/]+)?$/;

/** A matrix.to link's target ("#/…") and its via servers, if `input` is one. */
function fromMatrixTo(input: string): { target: string; via: string[] } | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "matrix.to" || !url.hash.startsWith("#/")) return null;
  const [path, query = ""] = url.hash.slice(2).split("?");
  const target = decodeURIComponent(path.split("/")[0]);
  const via = new URLSearchParams(query).getAll("via").filter((s) => /^[^\s/]+$/.test(s));
  return { target, via };
}

/** A user ID from `@user:server` or a matrix.to link to one; null if it isn't one. */
export function parseUserId(input: string): string | null {
  const s = input.trim();
  const target = fromMatrixTo(s)?.target ?? s;
  return USER_ID.test(target) ? target : null;
}

/** A room to join, from `#alias:server`, `!id:server` or a matrix.to link to one; null if it isn't one. */
export function parseRoomAddress(input: string): { idOrAlias: string; via: string[] } | null {
  const s = input.trim();
  const link = fromMatrixTo(s);
  const target = link?.target ?? s;
  if (!ROOM_ALIAS.test(target) && !ROOM_ID.test(target)) return null;
  return { idOrAlias: target, via: link?.via ?? [] };
}

/** A direct message with `userId` that's still usable: we're in it, and they're in it or invited. */
export function existingDm(client: MatrixClient, userId: string): string | null {
  const direct = client.getAccountData(EventType.Direct)?.getContent<Record<string, unknown>>() ?? {};
  const ids = Array.isArray(direct[userId]) ? (direct[userId] as unknown[]) : [];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const room = client.getRoom(id);
    if (room?.getMyMembership() !== KnownMembership.Join) continue;
    const theirs = room.getMember(userId)?.membership;
    if (theirs === KnownMembership.Join || theirs === KnownMembership.Invite) return id;
  }
  return null;
}

export class StartError extends Error {}

/** End-to-end encryption on from the start, as Element does for private conversations. */
const ENCRYPTED = [{ type: EventType.RoomEncryption, state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }];

/**
 * Open a direct message with `userId`: the existing one if there is one,
 * otherwise a new encrypted room inviting them, recorded as a DM (m.direct).
 * Returns its room ID.
 */
export async function startDm(client: MatrixClient, userId: string): Promise<string> {
  if (userId === client.getUserId()) throw new StartError("That's you.");
  const existing = existingDm(client, userId);
  if (existing) return existing;
  try {
    await client.getProfileInfo(userId);
  } catch (e) {
    const code = (e as { errcode?: string; data?: { errcode?: string } })?.data?.errcode;
    if (code === "M_NOT_FOUND") throw new StartError(`There's no one called ${userId}.`);
    // Some servers don't share profiles; go on and let the invite decide.
  }
  const { room_id } = await client.createRoom({
    preset: Preset.TrustedPrivateChat,
    is_direct: true,
    invite: [userId],
    initial_state: ENCRYPTED,
  });
  // Record it as a DM, keeping every other entry (read as late as possible).
  const direct = { ...(client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {}) };
  const ids = Array.isArray(direct[userId]) ? direct[userId].filter((x) => typeof x === "string") : [];
  direct[userId] = [...ids, room_id];
  try {
    await client.setAccountData(EventType.Direct, direct);
  } catch {
    // The room works anyway; it just shows under Rooms until marked.
  }
  return room_id;
}

/**
 * Create a room. A private one is invite-only and encrypted; a public one
 * can be joined by anyone with its address, and isn't encrypted (as in
 * Element: encryption doesn't protect a room anyone can join).
 */
export async function createRoom(
  client: MatrixClient,
  opts: { name: string; topic?: string; isPublic: boolean },
): Promise<string> {
  const name = opts.name.trim();
  if (!name) throw new StartError("Give the room a name.");
  const topic = opts.topic?.trim();
  const { room_id } = await client.createRoom({
    name,
    ...(topic ? { topic } : {}),
    preset: opts.isPublic ? Preset.PublicChat : Preset.PrivateChat,
    ...(opts.isPublic ? {} : { initial_state: ENCRYPTED }),
  });
  return room_id;
}

/** Join a room by its address (see parseRoomAddress). Returns its room ID. */
export async function joinByAddress(client: MatrixClient, input: string): Promise<string> {
  const address = parseRoomAddress(input);
  if (!address) throw new StartError("That isn't a room address. It looks like #room:server.");
  const room = await client.joinRoom(address.idOrAlias, address.via.length ? { viaServers: address.via } : {});
  return room.roomId;
}
