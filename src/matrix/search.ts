import { EventType, RelationType, SearchOrderBy, type MatrixClient, type Room } from "matrix-js-sdk";
import { stripReplyFallback } from "./events";

export class SearchError extends Error {}

/** A message found by search, as it reads now (with its latest edit applied). */
export interface SearchHit {
  /** The original message's ID (an edit's hit is shown as its message). */
  id: string;
  sender: string;
  ts: number;
  /** The whole plain-text body (never shown as HTML). */
  body: string;
  edited: boolean;
}

export interface SearchPage {
  /** Matching messages, newest first. */
  hits: SearchHit[];
  /** Pass to `searchRoom` for older matches; absent when there are none. */
  nextBatch?: string;
  /** The server's estimate of how many matches there are in all. */
  count?: number;
}

/**
 * Whether this room can be searched. The server can't read encrypted
 * messages, so it can't search them (Element in a browser can't either).
 */
export function searchUnavailable(room: Room): string | null {
  return room.hasEncryptionStateEvent()
    ? "Messages here are encrypted, so the server can't search them, and searching on this device isn't supported yet."
    : null;
}

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const str = (v: unknown): v is string => typeof v === "string";

/** A message content: a string msgtype and body. */
function messageContent(v: unknown): { msgtype: string; body: string } | null {
  const c = obj(v);
  return c && str(c.msgtype) && str(c.body) ? { msgtype: c.msgtype, body: c.body } : null;
}

/** A message event from this room (any message, edits included). */
function message(raw: unknown, roomId: string): Raw | null {
  const e = obj(raw);
  if (!e || !str(e.event_id) || e.room_id !== roomId || !str(e.sender) || typeof e.origin_server_ts !== "number") return null;
  return e.type === EventType.RoomMessage && messageContent(e.content) ? e : null;
}

/** Whether `e` claims to replace another event, well-formed or not. */
function isReplacement(e: Raw): boolean {
  return obj(obj(e.content)?.["m.relates_to"])?.rel_type === RelationType.Replace;
}

/** If `e` is a well-formed edit, the message it edits and its new content. */
function editOf(e: Raw): { target: string; content: { msgtype: string; body: string } } | null {
  const content = obj(e.content)!;
  const rel = obj(content["m.relates_to"]);
  if (rel?.rel_type !== RelationType.Replace || !str(rel.event_id)) return null;
  const next = messageContent(content["m.new_content"]);
  return next ? { target: rel.event_id, content: next } : null;
}

/**
 * How `original` reads now: its bundled latest edit applied, when that is
 * a valid edit of it by the same sender.
 */
function asItReadsNow(original: Raw, roomId: string): SearchHit {
  const content = messageContent(original.content)!;
  const isReply = !!obj(obj(obj(original.content)?.["m.relates_to"])?.["m.in_reply_to"]);
  const hit: SearchHit = {
    id: original.event_id as string,
    sender: original.sender as string,
    ts: original.origin_server_ts as number,
    body: stripReplyFallback(content.body, isReply),
    edited: false,
  };
  const bundled = message(obj(obj(obj(original.unsigned)?.["m.relations"])?.[RelationType.Replace]), roomId);
  const edit = bundled && editOf(bundled);
  if (bundled && edit && edit.target === hit.id && bundled.sender === hit.sender) {
    hit.body = edit.content.body;
    hit.edited = true;
  }
  return hit;
}

/**
 * Search this room's messages on the server (newest first), a page at a
 * time. Each hit shows its message as it reads now: an original with its
 * latest edit applied, and a match found only in an edit is shown as the
 * message it edits (fetched, with that message's latest edit). Results
 * that aren't well-formed messages from this room are left out.
 */
export async function searchRoom(
  client: MatrixClient,
  room: Room,
  term: string,
  nextBatch?: string,
  signal?: AbortSignal,
): Promise<SearchPage> {
  const why = searchUnavailable(room);
  if (why) throw new SearchError(why);
  const search_term = term.trim();
  if (!search_term) throw new SearchError("Type something to search for.");
  const res = await client.search(
    {
      body: {
        search_categories: {
          room_events: { search_term, filter: { rooms: [room.roomId] }, order_by: SearchOrderBy.Recent },
        },
      },
      next_batch: nextBatch,
    },
    signal,
  );
  const events = obj(obj(obj(res)?.search_categories)?.room_events);
  const results = Array.isArray(events?.results) ? events.results : [];

  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    const e = message(obj(r)?.result, room.roomId);
    if (!e) continue;
    const edit = editOf(e);
    // A malformed edit isn't a message of its own: leave it out.
    if (!edit && isReplacement(e)) continue;
    let original: Raw | null = e;
    if (edit) {
      if (seen.has(edit.target)) continue;
      // Matched in an edit: show the message it edits, as it reads now.
      try {
        original = message(await client.fetchRoomEvent(room.roomId, edit.target), room.roomId);
      } catch {
        original = null;
      }
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      // Only an edit of the sender's own, unedited-by-relation message counts.
      if (!original || original.sender !== e.sender || isReplacement(original)) continue;
    }
    const hit = asItReadsNow(original, room.roomId);
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    hits.push(hit);
  }
  return {
    hits,
    nextBatch: str(events?.next_batch) && events.next_batch ? events.next_batch : undefined,
    count: typeof events?.count === "number" ? events.count : undefined,
  };
}
