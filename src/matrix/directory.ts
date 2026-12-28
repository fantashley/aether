// The public room directory: rooms a homeserver lists for anyone to find
// and join, as in Element's "Explore rooms".
import type { MatrixClient } from "matrix-js-sdk";

/** What it takes to join a room that a directory lists. */
export interface Joinable {
  roomId: string;
  /** Joining takes asking first (knock): it isn't open to all. */
  askToJoin: boolean;
  /** Of those, one that some may join without asking (knock_restricted): members of a space it names, say. */
  mayJoin: boolean;
  /** Servers to join it through. */
  via: string[];
}

/** How a room with this join rule is joined. */
export const joiningBy = (rule: unknown) => ({ askToJoin: rule === "knock" || rule === "knock_restricted", mayJoin: rule === "knock_restricted" });

export interface PublicRoom extends Joinable {
  name: string;
  topic?: string;
  alias?: string;
  avatarUrl?: string;
  members: number;
  isSpace: boolean;
}

/** How many to ask for at a time. */
export const PAGE_SIZE = 30;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The server in a Matrix ID or alias (`#room:example.org` → `example.org`), if it has one. */
function serverOf(id: string | undefined): string | undefined {
  const i = id?.indexOf(":") ?? -1;
  return i > 0 ? id!.slice(i + 1) : undefined;
}

/** One room from the server's list, or null if it isn't usable (no room ID). */
export function toPublicRoom(raw: unknown, homeserver: string | null): PublicRoom | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const roomId = str(r.room_id);
  if (!roomId?.startsWith("!")) return null;
  const alias = str(r.canonical_alias) ?? (Array.isArray(r.aliases) ? r.aliases.map(str).find((a) => a?.startsWith("#")) : undefined);
  const name = str(r.name) ?? alias ?? roomId;
  const members = typeof r.num_joined_members === "number" && Number.isFinite(r.num_joined_members) && r.num_joined_members > 0 ? Math.floor(r.num_joined_members) : 0;
  const avatar = str(r.avatar_url);
  const via = [...new Set([serverOf(alias), serverOf(roomId), homeserver].filter((s): s is string => !!s))];
  return {
    roomId,
    name,
    topic: str(r.topic),
    alias,
    avatarUrl: avatar?.startsWith("mxc://") ? avatar : undefined,
    members,
    isSpace: r.room_type === "m.space",
    ...joiningBy(r.join_rule),
    via,
  };
}

/** A page of the homeserver's public rooms matching `term` (all, if blank), and where the next page starts. */
export async function searchPublicRooms(client: MatrixClient, term: string, since?: string): Promise<{ rooms: PublicRoom[]; next?: string }> {
  const filter = term.trim();
  const res = await client.publicRooms({ limit: PAGE_SIZE, since, filter: filter ? { generic_search_term: filter } : {} });
  const homeserver = client.getDomain();
  const rooms = (Array.isArray(res?.chunk) ? res.chunk : []).map((r) => toPublicRoom(r, homeserver)).filter((r): r is PublicRoom => !!r);
  return { rooms, next: str(res?.next_batch) };
}

/**
 * Join a room from a directory, or ask to (knock) when it takes asking. Returns whether
 * you're in now (false: asked). The directory doesn't say who may join without
 * asking, so where some may, the server is asked to let you in first.
 */
export async function joinListedRoom(client: MatrixClient, room: Joinable): Promise<boolean> {
  const opts = room.via.length ? { viaServers: room.via } : {};
  if (room.askToJoin) {
    if (room.mayJoin) {
      try {
        await client.joinRoom(room.roomId, opts);
        return true;
      } catch (err) {
        // Any refusal means asking instead: it isn't always M_FORBIDDEN, as when no
        // server could check you're in the space. Not when it's asked to slow down,
        // or never answered as a Matrix server does, or wasn't sent the request
        // (refuseWhenStale).
        const { errcode, httpStatus } = err as { errcode?: string; httpStatus?: number };
        if (!errcode || errcode === "M_LIMIT_EXCEEDED" || httpStatus === 429 || errcode === "AETHER_NOT_FRESH") throw err;
      }
    }
    await client.knockRoom(room.roomId, opts);
    return false;
  }
  await client.joinRoom(room.roomId, opts);
  return true;
}
