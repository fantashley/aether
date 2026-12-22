import { ClientEvent, EventType, KnownMembership, Method, Preset, type MatrixClient } from "matrix-js-sdk";
import { NotFresh, isFresh, whenFresh } from "./freshness";

// Starting conversations: a direct message, a new room, or joining one by
// its address. Everything a person types is checked before any request.

/**
 * A server name, as the spec has it: a DNS name or IPv4 address
 * (`[A-Za-z0-9.-]`), or an IPv6 literal in brackets (checked by the URL
 * parser), with an optional port of 1 to 5 digits.
 */
export function isServerName(s: string): boolean {
  let host = s;
  let port = "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0) return false;
    host = s.slice(0, end + 1);
    port = s.slice(end + 1);
    if (!/^\[[0-9A-Fa-f:.]+\]$/.test(host)) return false;
    try {
      // The URL parser takes only a valid IPv6 address in brackets (it may normalize it).
      if (!new URL(`http://${host}/`).hostname.startsWith("[")) return false;
    } catch {
      return false;
    }
  } else {
    const colon = s.indexOf(":");
    if (colon >= 0) {
      host = s.slice(0, colon);
      port = s.slice(colon);
    }
    if (!/^[A-Za-z0-9.-]{1,255}$/.test(host)) return false;
  }
  return port === "" || /^:[0-9]{1,5}$/.test(port);
}

/**
 * `sigil` + a localpart matching `local` + `:` + a server name. With
 * `serverOptional`, the `:server` part may be missing (newer room IDs).
 */
function isId(s: string, sigil: string, local: RegExp, serverOptional = false): boolean {
  if (!s.startsWith(sigil)) return false;
  const colon = s.indexOf(":");
  const localpart = colon < 0 ? s.slice(1) : s.slice(1, colon);
  if (!local.test(localpart)) return false;
  return colon < 0 ? serverOptional : isServerName(s.slice(colon + 1));
}

// Localparts: user IDs may hold any printable ASCII but ':' (historical IDs
// included); aliases anything but ':' and whitespace. Room IDs are opaque.
const isUserId = (s: string) => isId(s, "@", /^[\x21-\x39\x3B-\x7E]+$/);
const isAlias = (s: string) => isId(s, "#", /^[^:\s]+$/);
const isRoomId = (s: string) => isId(s, "!", /^[A-Za-z0-9._~+/=-]+$/, true);

/** A matrix.to link's target ("#/…"), any event in it, and its via servers, if `input` is one. */
function fromMatrixTo(input: string): { target: string; eventId?: string; via: string[] } | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "matrix.to" || url.pathname !== "/" || !url.hash.startsWith("#/")) return null;
  const [path, query = ""] = url.hash.slice(2).split("?");
  let target: string;
  let eventId: string | undefined;
  try {
    const parts = path.split("/");
    // A target, and at most an event in it.
    if (parts.length > 2) return null;
    const [first, second] = parts;
    target = decodeURIComponent(first);
    if (second) eventId = decodeURIComponent(second);
  } catch {
    return null; // A broken escape (or one typed half-way).
  }
  if (eventId !== undefined && !/^\$[^\s]+$/.test(eventId)) return null;
  const via = new URLSearchParams(query).getAll("via");
  // A link that names servers wrongly is refused, not quietly trimmed.
  if (!via.every(isServerName)) return null;
  return { target, eventId, via };
}

/**
 * A matrix.to link to a room, or to a message in one: the room's alias or
 * ID, the message's event ID if any, and servers to join through. Null if
 * `href` isn't such a link.
 */
export function parseMatrixLink(href: string): { idOrAlias: string; eventId?: string; via: string[] } | null {
  if (!href.startsWith("https://matrix.to/")) return null;
  const t = fromMatrixTo(href);
  if (!t || (!isAlias(t.target) && !isRoomId(t.target))) return null;
  return { idOrAlias: t.target, eventId: t.eventId, via: t.via };
}

/** A matrix.to link, or what was typed if it isn't one; null for a matrix.to link that's broken. */
function targetOf(s: string): { target: string; via: string[] } | null {
  if (s.startsWith("https://matrix.to/")) return fromMatrixTo(s);
  return { target: s, via: [] };
}

/** A user ID from `@user:server` or a matrix.to link to one; null if it isn't one. */
export function parseUserId(input: string): string | null {
  const t = targetOf(input.trim());
  return t && isUserId(t.target) ? t.target : null;
}

/** A room to join, from `#alias:server`, `!id:server` or a matrix.to link to one; null if it isn't one. */
export function parseRoomAddress(input: string): { idOrAlias: string; via: string[] } | null {
  const t = targetOf(input.trim());
  if (!t || (!isAlias(t.target) && !isRoomId(t.target))) return null;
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
 * Refuse a user ID with no account behind it (StartError). Servers that
 * don't share profiles are given the benefit of the doubt: the invite
 * itself decides then.
 */
export async function checkUserExists(client: MatrixClient, userId: string): Promise<void> {
  try {
    await client.getProfileInfo(userId);
  } catch (e) {
    const code = (e as { data?: { errcode?: string } })?.data?.errcode;
    if (code === "M_NOT_FOUND") throw new StartError(`There's no one called ${userId}.`);
  }
}

/**
 * Open a direct message with `userId`: the existing one if there is one,
 * otherwise a new encrypted room inviting them, recorded as a DM (m.direct).
 * Returns its room ID.
 */
export async function startDm(client: MatrixClient, userId: string): Promise<string> {
  if (userId === client.getUserId()) throw new StartError("That's you.");
  // Which conversations are DMs may have changed on another device.
  if (!isFresh(client)) throw new StartError(new NotFresh().message);
  const existing = await existingDm(client, userId);
  if (existing) return existing;
  await checkUserExists(client, userId);
  const { room_id } = await client.createRoom({
    preset: Preset.TrustedPrivateChat,
    is_direct: true,
    invite: [userId],
    initial_state: ENCRYPTED,
  });
  await recordDm(client, userId, room_id);
  return room_id;
}

/** How long to wait for a new DM to show as one. */
const SHOWN_MS = 10_000;
const recording = new WeakMap<MatrixClient, Promise<void>>();

/**
 * Add a room to the account's DMs, keeping every other entry: one at a time,
 * each from the list as the server has it by then. What sync last brought may
 * lack one just added here or on another device. If it can't be done, the
 * room works anyway; it just shows under Rooms until marked.
 */
function recordDm(client: MatrixClient, userId: string, roomId: string): Promise<void> {
  const mine = (recording.get(client) ?? Promise.resolve()).then(() => addDm(client, userId, roomId)).catch(() => {});
  recording.set(client, mine);
  return mine.then(() => shownAsDm(client, userId, roomId));
}

const holds = (list: Record<string, unknown>, userId: string, roomId: string) => Array.isArray(list[userId]) && list[userId].includes(roomId);

async function addDm(client: MatrixClient, userId: string, roomId: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    if (!(await whenFresh(client, 30_000))) return;
    try {
      const list = await directOnServer(client);
      if (holds(list, userId, roomId)) return;
      const ids = Array.isArray(list[userId]) ? list[userId].filter((x) => typeof x === "string") : [];
      await client.setAccountDataRaw(EventType.Direct, { ...list, [userId]: [...ids, roomId] } as Record<string, string[]>);
      return;
    } catch (err) {
      // The server's own refusal is final; a bad connection, or being out of date by then, isn't.
      const { httpStatus, errcode } = err as { httpStatus?: number; errcode?: string };
      if (httpStatus !== undefined && errcode !== "AETHER_NOT_FRESH") return;
    }
  }
}

/** The DMs as the server has them now. (The SDK's own getter answers from the last sync.) */
async function directOnServer(client: MatrixClient): Promise<Record<string, unknown>> {
  try {
    const path = `/user/${encodeURIComponent(client.getUserId()!)}/account_data/${EventType.Direct}`;
    const list = await client.http.authedRequest<unknown>(Method.Get, path);
    return list && typeof list === "object" && !Array.isArray(list) ? (list as Record<string, unknown>) : {};
  } catch (err) {
    if ((err as { errcode?: string }).errcode === "M_NOT_FOUND") return {};
    throw err;
  }
}

/** Resolves once sync has brought the room as a DM, or after a while. */
function shownAsDm(client: MatrixClient, userId: string, roomId: string): Promise<void> {
  const shown = () => holds(client.getAccountData(EventType.Direct)?.getContent<Record<string, unknown>>() ?? {}, userId, roomId);
  if (shown()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      client.off(ClientEvent.AccountData, onData);
      resolve();
    };
    const onData = () => shown() && done();
    const timer = setTimeout(done, SHOWN_MS);
    client.on(ClientEvent.AccountData, onData);
  });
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
