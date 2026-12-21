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

function world(response: unknown, opts: { encrypted?: boolean; events?: Record<string, unknown> } = {}) {
  const room = { roomId: "!r", hasEncryptionStateEvent: () => opts.encrypted ?? false } as unknown as Room;
  const client = {
    search: vi.fn(async () => response),
    fetchRoomEvent: vi.fn(async (_r: string, id: string) => {
      if (!opts.events?.[id]) throw Object.assign(new Error("404"), { data: { errcode: "M_NOT_FOUND" } });
      return opts.events[id];
    }),
  } as unknown as MatrixClient;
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
    expect(page.hits).toEqual([{ id: "$a", sender: "@bob:hs", ts: 1000, body: "hello $a", edited: false }]);
    expect(page).toMatchObject({ nextBatch: "nb", count: 7 });
  });

  it("shows the whole body, without a reply's quote", async () => {
    const { room, client } = world({
      search_categories: {
        room_events: {
          results: [
            {
              result: msg("$m", {
                content: { msgtype: "m.text", body: "> <@al:hs> earlier\n\nfirst line\nthe needle is here", "m.relates_to": { "m.in_reply_to": { event_id: "$e" } } },
              }),
            },
          ],
        },
      },
    });
    expect((await searchRoom(client, room, "needle")).hits[0].body).toBe("first line\nthe needle is here");
  });

  it("shows an edited message as it reads now", async () => {
    const edit = (id: string, target: string, body: string, sender = "@bob:hs") =>
      msg(id, {
        sender,
        content: { msgtype: "m.text", body: `* ${body}`, "m.new_content": { msgtype: "m.text", body }, "m.relates_to": { rel_type: "m.replace", event_id: target } },
      });
    const latest = edit("$e2", "$orig", "now reads this");
    const original = msg("$orig", { content: { msgtype: "m.text", body: "secret I removed" }, unsigned: { "m.relations": { "m.replace": latest } } });
    const { room, client } = world(
      {
        search_categories: {
          room_events: {
            results: [
              { result: edit("$e1", "$orig", "an older edit with the term") }, // Matched only in an earlier edit.
              { result: original },
              { result: edit("$forged", "$theirs", "not yours to edit", "@mallory:hs") },
              { result: edit("$lost", "$gone", "edit of something missing") },
            ],
          },
        },
      },
      { events: { $orig: original, $theirs: msg("$theirs") } },
    );
    const page = await searchRoom(client, room, "term");
    // One hit for the message, reading as its latest edit; the forged and orphaned edits are dropped.
    expect(page.hits).toEqual([{ id: "$orig", sender: "@bob:hs", ts: 1000, body: "now reads this", edited: true }]);
  });

  it("won't resolve an edit to a target that is itself a replacement, even a malformed one", async () => {
    const malformed = msg("$t", { content: { msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace", event_id: "$z" } } });
    const edit = msg("$e", {
      content: { msgtype: "m.text", body: "* term", "m.new_content": { msgtype: "m.text", body: "term" }, "m.relates_to": { rel_type: "m.replace", event_id: "$t" } },
    });
    const { room, client } = world({ search_categories: { room_events: { results: [{ result: edit }] } } }, { events: { $t: malformed } });
    expect((await searchRoom(client, room, "term")).hits).toEqual([]);
  });

  it("ignores a bundled edit by someone else", async () => {
    const forged = msg("$f", {
      sender: "@mallory:hs",
      content: { msgtype: "m.text", body: "* x", "m.new_content": { msgtype: "m.text", body: "x" }, "m.relates_to": { rel_type: "m.replace", event_id: "$o" } },
    });
    const { room, client } = world({ search_categories: { room_events: { results: [{ result: msg("$o", { unsigned: { "m.relations": { "m.replace": forged } } }) }] } } });
    expect((await searchRoom(client, room, "x")).hits[0]).toMatchObject({ body: "hello $o", edited: false });
  });

  it("leaves out results that aren't this room's well-formed messages", async () => {
    const { room, client } = world({
      search_categories: {
        room_events: {
          results: [
            { result: msg("$ok") },
            { result: msg("$other", { room_id: "!elsewhere" }) },
            { result: msg("$state", { type: "m.room.topic" }) },
            { result: msg("$nobody", { content: { msgtype: "m.text", body: 5 } }) },
            { result: msg("$notype", { content: { body: "no msgtype" } }) },
            { result: msg("$badtype", { content: { msgtype: 3, body: "bad msgtype" } }) },
            { result: msg("$badedit", { content: { msgtype: "m.text", body: "* fallback", "m.relates_to": { rel_type: "m.replace", event_id: "$ok" } } }) },
            { result: msg("$badedit2", { content: { msgtype: "m.text", body: "* fb", "m.new_content": { body: 1 }, "m.relates_to": { rel_type: "m.replace", event_id: "$ok" } } }) },
            { result: null },
            null,
            { result: msg("$nots", { origin_server_ts: "yesterday" }) },
          ],
        },
      },
    });
    const page = await searchRoom(client, room, "x");
    expect(page.hits.map((h) => h.id)).toEqual(["$ok"]);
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
