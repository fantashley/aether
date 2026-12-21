import { EventType, KnownMembership, Preset, type MatrixClient } from "matrix-js-sdk";

// Starting conversations: a direct message, a new room, or joining one by
// its address. Everything a person types is checked before any request.

// A server name, as the spec has it: a DNS name, IPv4 address or [IPv6]
// literal, with an optional port.
const SERVER = String.raw`(?:\[[0-9A-Fa-f:.]{2,45}\]|[A-Za-z0-9.-]{1,255})(?::[0-9]{1,5})?`;
const SERVER_NAME = new RegExp(`^${SERVER}$`);
// Localparts: user IDs may hold any printable ASCII but ':' (historical IDs
// included); aliases anything but ':' and whitespace. Room IDs are opaque,
// with or without a server (newer room versions have none).
const USER_ID = new RegExp(`^@[\x21-\x39\x3B-\x7E]+:${SERVER}$`);
const ROOM_ALIAS = new RegExp(`^#[^:\s]+:${SERVER}$`);
const ROOM_ID = new RegExp(`^![A-Za-z0-9._~+/=-]+(?::${SERVER})?$`);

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
  let target: string;
  try {
    target = decodeURIComponent(path.split("/")[0]);
  } catch {
    return null; // A broken escape (or one typed half-way).
  }
  const via = new URLSearchParams(query).getAll("via");
  // A link that names servers wrongly is refused, not quietly trimmed.
  if (!via.every((s) => SERVER_NAME.test(s))) return null;
  return { target, via };
}

/** A matrix.to link, or what was typed if it isn't one; null for a matrix.to link that's broken. */
function targetOf(s: string): { target: string; via: string[] } | null {
  if (s.startsWith("https://matrix.to/")) return fromMatrixTo(s);
  return { target: s, via: [] };
}

/** A user ID from `@user:server` or a matrix.to link to one; null if it isn't one. */
export function parseUserId(input: string): string | null {
  const t = targetOf(input.trim());
  return t && USER_ID.test(t.target) ? t.target : null;
}

/** A room to join, from `#alias:server`, `!id:server` or a matrix.to link to one; null if it isn't one. */
export function parseRoomAddress(input: string): { idOrAlias: string; via: string[] } | null {
  const t = targetOf(input.trim());
  if (!t || (!ROOM_ALIAS.test(t.target) && !ROOM_ID.test(t.target))) return null;
  return { idOrAlias: t.target, via: t.via };
}

/**
 * A direct message with `userId` that's still usable: we're in it, and
 * they're in it or invited. Members are loaded lazily, so a room that
 * doesn't know their membership yet loads its members before it's ruled
 * out (a failure to load throws rather than lead to a duplicate DM).
 */
export async function existingDm(client: MatrixClient, userId: string): Promise<string | null> {
  const direct = client.getAccountData(EventType.Direct)?.getContent<Record<string, unknown>>() ?? {};
  const ids = Array.isArray(direct[userId]) ? (direct[userId] as unknown[]) : [];
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const room = client.getRoom(id);
    if (room?.getMyMembership() !== KnownMembership.Join) continue;
    if (!room.getMember(userId)) await room.loadMembersIfNeeded();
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
  const existing = await existingDm(client, userId);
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
