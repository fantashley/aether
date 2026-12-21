import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { searchRoom, SearchError } from "./search";

const msg = (id: string, extra: Record<string, unknown> = {}) => ({
  event_id: id,
  room_id: "!r",
  sender: "@bob:hs",
  origin_server_ts: 1000,
  type: "m.room.message",
  content: { msgtype: "m.text", body: `hello ${id}` },
  ...extra,
});

function world(response: unknown, opts: { encrypted?: boolean } = {}) {
  const room = { roomId: "!r", hasEncryptionStateEvent: () => opts.encrypted ?? false } as unknown as Room;
  const client = { search: vi.fn(async () => response) } as unknown as MatrixClient;
  return { room, client };
}

describe("searching a room", () => {
  it("asks for this room's messages, newest first, page by page", async () => {
    const { room, client } = world({ search_categories: { room_events: { results: [{ rank: 1, result: msg("$a") }], next_batch: "nb", count: 7 } } });
    const signal = new AbortController().signal;
    const page = await searchRoom(client, room, "  hello ", "prev", signal);
    expect(client.search).toHaveBeenCalledWith(
      {
        body: { search_categories: { room_events: { search_term: "hello", filter: { rooms: ["!r"] }, order_by: "recent" } } },
        next_batch: "prev",
      },
      signal,
    );
    expect(page.hits.map((e) => e.getId())).toEqual(["$a"]);
    expect(page).toMatchObject({ nextBatch: "nb", count: 7 });
  });

  it("leaves out results that aren't this room's well-formed messages, and edits", async () => {
    const { room, client } = world({
      search_categories: {
        room_events: {
          results: [
            { result: msg("$ok") },
            { result: msg("$other", { room_id: "!elsewhere" }) },
            { result: msg("$state", { type: "m.room.topic" }) },
            { result: msg("$nobody", { content: { body: 5 } }) },
            { result: msg("$edit", { content: { msgtype: "m.text", body: "* hi", "m.new_content": { body: "hi" }, "m.relates_to": { rel_type: "m.replace", event_id: "$ok" } } }) },
            { result: null },
            null,
            { result: msg("$nots", { origin_server_ts: "yesterday" }) },
          ],
        },
      },
    });
    const page = await searchRoom(client, room, "x");
    expect(page.hits.map((e) => e.getId())).toEqual(["$ok"]);
    expect(page.nextBatch).toBeUndefined();
  });

  it("copes with a malformed response", async () => {
    for (const bad of [null, {}, { search_categories: {} }, { search_categories: { room_events: { results: "no", next_batch: 3 } } }]) {
      const { room, client } = world(bad);
      await expect(searchRoom(client, room, "x")).resolves.toEqual({ hits: [], nextBatch: undefined, count: undefined });
    }
  });

  it("refuses encrypted rooms and empty searches without asking the server", async () => {
    const enc = world({}, { encrypted: true });
    await expect(searchRoom(enc.client, enc.room, "x")).rejects.toBeInstanceOf(SearchError);
    const plain = world({});
    await expect(searchRoom(plain.client, plain.room, "   ")).rejects.toBeInstanceOf(SearchError);
    expect(enc.client.search).not.toHaveBeenCalled();
    expect(plain.client.search).not.toHaveBeenCalled();
  });
});
