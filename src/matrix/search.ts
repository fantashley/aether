import { EventType, MatrixEvent, SearchOrderBy, type MatrixClient, type Room } from "matrix-js-sdk";
import { isEdit } from "./events";

export class SearchError extends Error {}

export interface SearchPage {
  /** Matching messages, newest first, as events (never shown as HTML). */
  hits: MatrixEvent[];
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

/** A search result we'll show: a message event from this room, with a body. */
function usable(raw: unknown, roomId: string): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  const content = e.content as Record<string, unknown> | undefined;
  return (
    typeof e.event_id === "string" &&
    e.room_id === roomId &&
    typeof e.sender === "string" &&
    typeof e.origin_server_ts === "number" &&
    e.type === EventType.RoomMessage &&
    !!content &&
    typeof content === "object" &&
    typeof content.body === "string"
  );
}

/**
 * Search this room's messages on the server (newest first), a page at a
 * time. Results that aren't well-formed messages from this room, and edits
 * (the edited message itself is found), are left out.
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
  const events = res?.search_categories?.room_events;
  const results = Array.isArray(events?.results) ? events.results : [];
  const hits = results
    .map((r) => (r && typeof r === "object" ? (r as { result?: unknown }).result : undefined))
    .filter((raw): raw is Record<string, unknown> => usable(raw, room.roomId))
    .map((raw) => new MatrixEvent(raw))
    .filter((e) => !isEdit(e));
  return {
    hits,
    nextBatch: typeof events?.next_batch === "string" && events.next_batch ? events.next_batch : undefined,
    count: typeof events?.count === "number" ? events.count : undefined,
  };
}
