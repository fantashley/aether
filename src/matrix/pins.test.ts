import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { pinnedIds, setPinned } from "./pins";

let rooms = 0;
/**
 * A room (a new one each time) whose synced state never catches up: only
 * the server knows the pins as they stand.
 */
function fakeRoom(pinned: unknown, server: string[] | null = Array.isArray(pinned) ? [...(pinned as string[])] : null) {
  const roomId = `!r${++rooms}`;
  const room = {
    roomId,
    currentState: { getStateEvents: () => (pinned === undefined ? undefined : { getContent: () => ({ pinned }) }) },
  } as unknown as Room;
  const sent: string[][] = [];
  const client = {
    getStateEvent: vi.fn(async () => {
      if (server === null) throw Object.assign(new Error("not found"), { errcode: "M_NOT_FOUND" });
      return { pinned: [...server] };
    }),
    sendStateEvent: vi.fn(async (_r: string, _t: string, content: { pinned: string[] }) => {
      sent.push(content.pinned);
      server = content.pinned;
      return { event_id: `$s${sent.length}` };
    }),
  };
  return { room, client: client as unknown as MatrixClient & typeof client, sent };
}

describe("pinned messages", () => {
  it("reads the pins, oldest first, keeping only event IDs, once each", () => {
    expect(pinnedIds(fakeRoom(["$a", 3, "$b", "$a", "", "nope"]).room)).toEqual(["$a", "$b"]);
    expect(pinnedIds(fakeRoom("$a").room)).toEqual([]);
    expect(pinnedIds(fakeRoom(undefined).room)).toEqual([]);
  });

  it("pins last as the newest and unpins only that one, keeping others' pins", async () => {
    const a = fakeRoom(["$a", "$b"]);
    await setPinned(a.client, a.room, "$c", true);
    expect(a.sent).toEqual([["$a", "$b", "$c"]]);
    const b = fakeRoom(["$a", "$b"]);
    await setPinned(b.client, b.room, "$a", false);
    expect(b.sent).toEqual([["$b"]]);
    const c = fakeRoom(["$a"]);
    await setPinned(c.client, c.room, "$a", true);
    await setPinned(c.client, c.room, "$z", false);
    expect(c.sent).toEqual([]);
  });

  it("starts from the server's list, not what sync has shown: others' pins and our quick earlier ones stay", async () => {
    // Sync shows [$a]; the server already has someone else's $x too.
    const r = fakeRoom(["$a"], ["$a", "$x"]);
    const b = setPinned(r.client, r.room, "$b", true);
    const c = setPinned(r.client, r.room, "$c", true);
    const d = setPinned(r.client, r.room, "$d", true);
    await Promise.all([b, c, d]);
    expect(r.sent).toEqual([["$a", "$x", "$b"], ["$a", "$x", "$b", "$c"], ["$a", "$x", "$b", "$c", "$d"]]);
    await setPinned(r.client, r.room, "$b", false);
    expect(r.sent.at(-1)).toEqual(["$a", "$x", "$c", "$d"]);
  });

  it("pins the first message in a room with none, and stops on other errors", async () => {
    const r = fakeRoom(undefined, null);
    await setPinned(r.client, r.room, "$a", true);
    expect(r.sent).toEqual([["$a"]]);
    const broken = fakeRoom(["$a"]);
    broken.client.getStateEvent.mockRejectedValueOnce(Object.assign(new Error("forbidden"), { errcode: "M_FORBIDDEN" }));
    await expect(setPinned(broken.client, broken.room, "$b", true)).rejects.toThrow("forbidden");
    expect(broken.sent).toEqual([]);
    // The queue carries on after a failure.
    await setPinned(broken.client, broken.room, "$b", true);
    expect(broken.sent).toEqual([["$a", "$b"]]);
  });
});
