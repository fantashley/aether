import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import {
  FAVORITE,
  LOW_PRIORITY,
  arrangeFavorites,
  byFavoriteOrder,
  PENDING_ORDER_GRACE_MS,
  clearPendingFavoriteOrders,
  favoriteOrder,
  isMarkedUnread,
  markRead,
  moveFavorite,
  planFavoriteOrder,
  roomLink,
  roomNotify,
  setFavoriteOrder,
  setMarkedUnread,
  setRoomNotify,
  setSection,
} from "./roomActions";

function room(over: Partial<Record<string, unknown>> = {}) {
  return {
    roomId: "!abc:hs.one",
    myUserId: "@me:hs.one",
    tags: {},
    getCanonicalAlias: () => null,
    getJoinedMembers: () => [{ userId: "@me:hs.one" }, { userId: "@a:hs.two" }, { userId: "@b:hs.three" }, { userId: "@c:hs.four" }],
    ...over,
  } as unknown as Room;
}

type Mock = ReturnType<typeof vi.fn>;
/** A client whose server holds `serverTags` (what getRoomTags returns, and set/delete change). */
function client(rule?: unknown, serverTags: Record<string, object> = {}) {
  const calls: string[] = [];
  const c = {
    calls,
    getRoomTags: vi.fn(async () => ({ tags: { ...serverTags } })),
    setRoomTag: vi.fn(async (_r: string, tag: string) => (calls.push(`set ${tag}`), (serverTags[tag] = {}), {})),
    deleteRoomTag: vi.fn(async (_r: string, tag: string) => (calls.push(`delete ${tag}`), delete serverTags[tag], {})),
    getRoomPushRule: vi.fn(() => rule),
    addPushRule: vi.fn(async () => ({})),
    deletePushRule: vi.fn(async () => ({})),
    setPushRuleActions: vi.fn(async () => ({})),
    setPushRuleEnabled: vi.fn(async () => ({})),
  };
  return c as unknown as MatrixClient & { calls: string[] } & Record<
    "setRoomTag" | "deleteRoomTag" | "addPushRule" | "deletePushRule" | "setPushRuleActions" | "setPushRuleEnabled",
    Mock
  >;
}
const notFound = Object.assign(new Error("not found"), { httpStatus: 404, errcode: "M_NOT_FOUND" });

describe("room sections", () => {
  it("removes the other section's tag before adding the new one", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`delete ${LOW_PRIORITY}`, `set ${FAVORITE}`]);
  });

  it("removes only tags the room has", async () => {
    const c = client();
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
    const d = client();
    await setSection(d, room(), LOW_PRIORITY, false);
    expect(d.calls).toEqual([]);
  });

  it("adds nothing if removing the other tag fails, so a room never has both", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    c.deleteRoomTag.mockRejectedValueOnce(new Error("offline"));
    await expect(setSection(c, room(), FAVORITE, true)).rejects.toThrow("offline");
    expect(c.setRoomTag).not.toHaveBeenCalled();
  });

  it("treats a tag that's gone by the time it's removed as removed", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    c.deleteRoomTag.mockRejectedValueOnce(notFound);
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
  });

  it("runs quick successive changes in order, so the last one wins", async () => {
    const server: Record<string, object> = { [LOW_PRIORITY]: {} };
    const c = client(undefined, server);
    let release: (() => void) | undefined;
    c.deleteRoomTag.mockImplementationOnce(
      (_r: string, tag: string) => new Promise((ok) => (release = () => (c.calls.push(`delete ${tag}`), delete server[tag], ok({})))),
    );
    // The synced tags never change in between; the server's do.
    const r = room({ tags: { [LOW_PRIORITY]: {} } });
    const first = setSection(c, r, FAVORITE, true);
    const second = setSection(c, r, LOW_PRIORITY, true);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(c.calls).toEqual([]);
    expect(c.deleteRoomTag).toHaveBeenCalledTimes(1);
    release!();
    await Promise.all([first, second]);
    expect(c.calls).toEqual([`delete ${LOW_PRIORITY}`, `set ${FAVORITE}`, `delete ${FAVORITE}`, `set ${LOW_PRIORITY}`]);
  });

  it("keeps going after a failed change", async () => {
    const c = client();
    c.setRoomTag.mockRejectedValueOnce(new Error("offline"));
    const r = room();
    await expect(setSection(c, r, FAVORITE, true)).rejects.toThrow("offline");
    await setSection(c, r, FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
  });
});

describe("notifications", () => {
  const ID = "!abc:hs.one";
  type Rule = { rule_id: string; actions: string[]; enabled: boolean; conditions?: object[] };
  /** A client whose own copy of the rules changes only when they're synced, as the SDK's does. */
  function pushClient(rule?: Omit<Rule, "rule_id">, override: Rule[] = []) {
    const server = { room: rule ? [{ rule_id: ID, ...rule }] : ([] as Rule[]), override };
    const read = () => ({ global: structuredClone(server) });
    const of = (kind: string) => server[kind as "room" | "override"];
    const c = {
      server,
      pushRules: read(),
      sync: () => void (c.pushRules = read()),
      http: { authedRequest: vi.fn(async (_method: string, _path: string) => read()) },
      addPushRule: vi.fn(async (_s: string, kind: string, id: string, body: { actions: string[] }) => void of(kind).push({ rule_id: id, enabled: true, ...body })),
      deletePushRule: vi.fn(async (_s: string, kind: string, id: string) => void of(kind).splice(of(kind).findIndex((r) => r.rule_id === id), 1)),
      setPushRuleActions: vi.fn(async (_s: string, kind: string, id: string, actions: string[]) => void (of(kind).find((r) => r.rule_id === id)!.actions = actions)),
      setPushRuleEnabled: vi.fn(async (_s: string, kind: string, id: string, enabled: boolean) => void (of(kind).find((r) => r.rule_id === id)!.enabled = enabled)),
    };
    return c;
  }
  const as = (c: ReturnType<typeof pushClient>) => c as unknown as MatrixClient;
  const mute = (over: Partial<Rule> = {}): Rule => ({ rule_id: "muted", actions: [], enabled: true, conditions: [{ kind: "event_match", key: "room_id", pattern: ID }], ...over });

  it("reads what the room notifies about, whichever app chose it", () => {
    const of = (...args: Parameters<typeof pushClient>) => roomNotify(as(pushClient(...args)), room());
    expect(of({ actions: ["dont_notify"], enabled: true })).toBe("mentions");
    expect(of({ actions: [], enabled: true })).toBe("mentions");
    expect(of({ actions: ["notify"], enabled: true })).toBe("all");
    expect(of({ actions: [], enabled: false })).toBe("all");
    expect(of()).toBe("all");
    expect(of(undefined, [mute()])).toBe("nothing");
    expect(of({ actions: [], enabled: true }, [mute({ actions: ["dont_notify"] })])).toBe("nothing");
    // Off, loud, for another room, or for only some of its messages: not muted.
    const other = [{ kind: "event_match", key: "room_id", pattern: "!other" }];
    for (const rule of [mute({ enabled: false }), mute({ actions: ["notify"] }), mute({ conditions: other }), mute({ conditions: [...mute().conditions!, { kind: "contains_display_name" }] }), mute({ conditions: [] })])
      expect(of(undefined, [rule])).toBe("all");
    expect(of(undefined, [mute({ conditions: [{ kind: "event_property_is", key: "room_id", value: ID }] })])).toBe("nothing");
    // Before the rules are loaded.
    expect(roomNotify({} as MatrixClient, room())).toBe("all");
  });

  it("gets to either choice from any state, and changes nothing that's so already", async () => {
    const rules = [undefined, ...[[], ["dont_notify"], ["notify"]].flatMap((actions) => [true, false].map((enabled) => ({ actions, enabled })))];
    for (const rule of rules)
      for (const muted of [false, true])
        for (const to of ["all", "mentions"] as const) {
          const c = pushClient(rule, muted ? [mute()] : []);
          const before = structuredClone(c.server);
          const was = roomNotify(as(c), room());
          await setRoomNotify(as(c), room(), to);
          c.sync();
          expect(roomNotify(as(c), room())).toBe(to);
          if (was === to) expect(c.server).toEqual(before);
        }
  });

  it("leaves rules that aren't about this room alone", async () => {
    const other = mute({ rule_id: "other", conditions: [{ kind: "event_match", key: "room_id", pattern: "!other" }] });
    const c = pushClient(undefined, [other, mute()]);
    await setRoomNotify(as(c), room(), "all");
    expect(c.server.override).toEqual([other]);
  });

  it("ends on the last choice, made before the first is done", async () => {
    const c = pushClient();
    await Promise.all([setRoomNotify(as(c), room(), "mentions"), setRoomNotify(as(c), room(), "all")]);
    expect(c.server.room).toEqual([]);
    // Nor does it trust rules it has from before another app's change.
    c.server.room.push({ rule_id: ID, actions: [], enabled: true });
    await setRoomNotify(as(c), room(), "all");
    expect(c.server.room).toEqual([]);
  });

  it("doesn't put an older answer over the rules sync brought meanwhile", async () => {
    const c = pushClient();
    const old = await c.http.authedRequest("GET", "/pushrules/");
    let answer!: (rules: typeof old) => void;
    c.http.authedRequest.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const change = setRoomNotify(as(c), room(), "mentions");
    await Promise.resolve();
    c.server.override.push(mute({ rule_id: "other", conditions: [{ kind: "event_match", key: "room_id", pattern: "!other" }] }));
    c.sync();
    answer(old);
    await change;
    expect(roomNotify(as(c), room({ roomId: "!other" }))).toBe("nothing");
  });

  it("says so when the rules can't be read, and the next change still runs", async () => {
    const c = pushClient();
    c.http.authedRequest.mockRejectedValueOnce(new Error("offline"));
    await expect(setRoomNotify(as(c), room(), "mentions")).rejects.toThrow("offline");
    await setRoomNotify(as(c), room(), "mentions");
    c.sync();
    expect(roomNotify(as(c), room())).toBe("mentions");
  });
});

describe("room links", () => {
  it("uses the alias when there is one", () => {
    expect(roomLink(room({ getCanonicalAlias: () => "#lounge:hs.one" }))).toBe("https://matrix.to/#/%23lounge%3Ahs.one");
  });

  it("otherwise links the id, with up to three servers to join through", () => {
    expect(roomLink(room())).toBe("https://matrix.to/#/!abc%3Ahs.one?via=hs.one&via=hs.two&via=hs.three");
  });

  it("links a message after the room", () => {
    expect(roomLink(room({ getCanonicalAlias: () => "#lounge:hs.one" }), "$ev:hs.one")).toBe("https://matrix.to/#/%23lounge%3Ahs.one/%24ev%3Ahs.one");
    expect(roomLink(room(), "$ev")).toBe("https://matrix.to/#/!abc%3Ahs.one/%24ev?via=hs.one&via=hs.two&via=hs.three");
  });
});

describe("your own order of favorites", () => {
  afterEach(() => {
    clearPendingFavoriteOrders();
    vi.useRealTimers();
  });
  // As the SDK does: each tag event replaces room.tags.
  const sync = (r: Room, order: number) => (r.tags = { [FAVORITE]: { order } });
  const fav = (id: string, order?: number) => room({ roomId: id, tags: { [FAVORITE]: order === undefined ? {} : { order } } });
  const ids = (rooms: Room[]) => rooms.map((r) => r.roomId);

  it("reads a favorite's order, ignoring bad values", () => {
    expect(favoriteOrder(room({ tags: { [FAVORITE]: { order: 0.25 } } }))).toBe(0.25);
    expect(favoriteOrder(room({ tags: { [FAVORITE]: { order: "0.25" } } }))).toBeUndefined();
    expect(favoriteOrder(room({ tags: { [FAVORITE]: {} } }))).toBeUndefined();
    expect(favoriteOrder(room())).toBeUndefined();
  });

  it("sorts by order, then those without one as they were", () => {
    const items = [{ id: "a" }, { id: "b", o: 0.9 }, { id: "c" }, { id: "d", o: 0.1 }, { id: "e", o: 0.9 }];
    expect(byFavoriteOrder(items, (i) => i.o).map((i) => i.id)).toEqual(["d", "b", "e", "a", "c"]);
  });

  it("changes only the moved room when it fits between its neighbors", () => {
    const plan = planFavoriteOrder([{ id: "a", order: 0.2 }, { id: "m", order: 0.9 }, { id: "b", order: 0.4 }], "m");
    expect([...plan]).toEqual([["m", 0.30000000000000004]]);
    expect([...planFavoriteOrder([{ id: "m", order: 0.5 }, { id: "a", order: 0.2 }], "m")]).toEqual([["m", 0.1]]);
    expect([...planFavoriteOrder([{ id: "a", order: 0.2 }, { id: "m" }], "m")]).toEqual([["m", 0.6]]);
  });

  it("spaces every room out when the others aren't in order, or there's no room between", () => {
    // Some have no order: all are numbered, in the new arrangement.
    expect([...planFavoriteOrder([{ id: "a" }, { id: "m", order: 0.5 }, { id: "b", order: 0.1 }], "m")]).toEqual([
      ["a", 0.25],
      ["b", 0.75],
    ]);
    // Too close together.
    const plan = planFavoriteOrder([{ id: "a", order: 0.3 }, { id: "m" }, { id: "b", order: 0.3000001 }], "m");
    expect([...plan.keys()]).toEqual(["a", "m", "b"]);
    // Equal orders aren't a strict order; a value that's already right isn't saved again.
    expect([...planFavoriteOrder([{ id: "a", order: 0.5 }, { id: "b", order: 0.5 }, { id: "m" }], "m")]).toEqual([
      ["a", 0.25],
      ["m", 0.75],
    ]);
  });

  it("saves an order, keeping the tag's other fields, and skips a room that's no longer a favorite", async () => {
    const c = client(undefined, { [FAVORITE]: { order: 0.1, other: true } });
    await setFavoriteOrder(c, "!abc:hs.one", 0.5);
    expect(c.setRoomTag).toHaveBeenCalledWith("!abc:hs.one", FAVORITE, { order: 0.5, other: true });
    const gone = client(undefined, {});
    await setFavoriteOrder(gone, "!abc:hs.one", 0.5);
    expect(gone.setRoomTag).not.toHaveBeenCalled();
  });

  it("moves a favorite to a place among the others", async () => {
    const c = client(undefined, { [FAVORITE]: {} });
    const all = [fav("!a", 0.2), fav("!b", 0.4), fav("!c", 0.6)];
    await moveFavorite(c, all, all, "!c", 0);
    expect(c.setRoomTag.mock.calls).toEqual([["!c", FAVORITE, { order: 0.1 }]]);
  });

  it("builds each move on the last, before sync shows it", async () => {
    // Saves succeed, but the rooms' synced tags never change.
    const c = client(undefined, { [FAVORITE]: {} });
    const all = [fav("!a", 0.2), fav("!b", 0.4), fav("!c", 0.6)];
    const shown = () => byFavoriteOrder(all, favoriteOrder);
    const first = moveFavorite(c, shown(), shown(), "!c", 1); // a, c, b
    expect(ids(shown())).toEqual(["!a", "!c", "!b"]);
    const second = moveFavorite(c, shown(), shown(), "!a", 1); // c, a, b
    await Promise.all([first, second]);
    expect(ids(shown())).toEqual(["!c", "!a", "!b"]);
    // Up, up again, at once: to the top.
    const third = moveFavorite(c, shown(), shown(), "!b", 1);
    const fourth = moveFavorite(c, shown(), shown(), "!b", 0);
    await Promise.all([third, fourth]);
    expect(ids(shown())).toEqual(["!b", "!c", "!a"]);
  });

  it("drops a pending order when its save fails, and once sync shows it", async () => {
    const c = client(undefined, { [FAVORITE]: {} });
    c.setRoomTag.mockRejectedValueOnce(new Error("offline"));
    const a = fav("!a", 0.2), b = fav("!b", 0.4);
    await expect(moveFavorite(c, [a, b], [a, b], "!b", 0)).rejects.toThrow("offline");
    expect(favoriteOrder(b)).toBe(0.4);
    await moveFavorite(c, [a, b], [a, b], "!b", 0);
    expect(favoriteOrder(b)).toBe(0.1);
    sync(b, 0.1);
    expect(favoriteOrder(b)).toBe(0.1);
    sync(b, 0.7); // Changed elsewhere later.
    expect(favoriteOrder(b)).toBe(0.7);
  });

  it("keeps a reversed move through an earlier write's echo", async () => {
    const c = client(undefined, { [FAVORITE]: {} });
    const a = fav("!a", 0.25), b = fav("!b", 0.5), cc = fav("!c", 0.75);
    const all = [a, b, cc];
    const shown = () => byFavoriteOrder(all, favoriteOrder);
    // B up, then straight back down, before any echo.
    const up = moveFavorite(c, shown(), shown(), "!b", 0);
    const down = moveFavorite(c, shown(), shown(), "!b", 1);
    // The synced value (still .5) matches, but writes are in flight: kept.
    expect(ids(shown())).toEqual(["!a", "!b", "!c"]);
    await Promise.all([up, down]);
    // Both done, no echo yet: the snapshot (.5) predates them, so it confirms nothing.
    expect(ids(shown())).toEqual(["!a", "!b", "!c"]);
    sync(b, 0.125); // The first write's echo, late.
    expect(ids(shown())).toEqual(["!a", "!b", "!c"]);
    const cUp = moveFavorite(c, shown(), shown(), "!c", 1);
    await cUp;
    expect(ids(shown())).toEqual(["!a", "!c", "!b"]);
    sync(b, 0.5);
    expect(ids(shown())).toEqual(["!a", "!c", "!b"]);
  });

  it("keeps a newer move when an older write fails", async () => {
    const c = client(undefined, { [FAVORITE]: {} });
    c.setRoomTag.mockRejectedValueOnce(new Error("offline"));
    const a = fav("!a", 0.25), b = fav("!b", 0.5);
    const shown = () => byFavoriteOrder([a, b], favoriteOrder);
    const first = moveFavorite(c, shown(), shown(), "!b", 0); // .125, fails
    const second = moveFavorite(c, shown(), shown(), "!b", 1); // .625, saved
    await expect(first).rejects.toThrow("offline");
    await second;
    expect(favoriteOrder(b)).toBe(0.625);
  });

  it("gives way to a change made elsewhere, once its grace runs out", async () => {
    vi.useFakeTimers();
    const c = client(undefined, { [FAVORITE]: {} });
    const a = fav("!a", 0.25), b = fav("!b", 0.5);
    await moveFavorite(c, [a, b], [a, b], "!b", 0);
    sync(b, 0.8); // Another device's, before ours ever shows.
    expect(favoriteOrder(b)).toBe(0.125);
    vi.advanceTimersByTime(PENDING_ORDER_GRACE_MS);
    expect(favoriteOrder(b)).toBe(0.8);
  });

  it("plans against hidden favorites too, so none share an order", async () => {
    // Home: x, a, c. A space shows only a and c; c moves above a.
    const c = client(undefined, { [FAVORITE]: {} });
    const x = fav("!x", 0.1), a = fav("!a", 0.2), cc = fav("!c", 0.6);
    await moveFavorite(c, [x, a, cc], [a, cc], "!c", 0);
    expect(c.setRoomTag.mock.calls).toEqual([["!c", FAVORITE, { order: 0.15000000000000002 }]]);
    expect(ids(byFavoriteOrder([x, a, cc], favoriteOrder))).toEqual(["!x", "!c", "!a"]);
  });

  it("fills the places of the rooms shown, keeping hidden ones in theirs", () => {
    const r = (id: string) => ({ roomId: id });
    const all = ["h1", "a", "h2", "b", "c", "h3"].map(r);
    const shown = ["c", "a", "b"].map(r); // Shown by activity, not your order.
    expect(arrangeFavorites(all, shown, "b", 0).map((x) => x.roomId)).toEqual(["h1", "b", "h2", "c", "a", "h3"]);
    expect(arrangeFavorites(all, [...shown, r("new")], "new", 0).map((x) => x.roomId)).toEqual(["h1", "new", "h2", "c", "a", "h3", "b"]);
  });
});

describe("mark as read", () => {
  const ev = (id: string, ts: number, status: unknown = null) => ({ getId: () => id, getTs: () => ts, status }) as unknown as import("matrix-js-sdk").MatrixEvent;
  const roomWith = (main: unknown[], threads: { events: unknown[]; replyToEvent?: unknown }[]) =>
    ({ getLiveTimeline: () => ({ getEvents: () => main }), getThreads: () => threads, getAccountData: () => undefined }) as unknown as Room;

  it("reads up to the newest message anywhere, threads included, with an unthreaded receipt", async () => {
    const send = vi.fn(async () => ({}));
    const c = { sendReadReceipt: send } as unknown as MatrixClient;
    const reply = ev("$reply", 300);
    // The only unread activity is a thread reply newer than the room's own latest.
    await markRead(c, roomWith([ev("$a", 100), ev("$b", 200)], [{ events: [ev("$root", 50), reply] }]));
    expect(send).toHaveBeenCalledWith(reply, "m.read", true);
  });

  it("uses a thread's latest reply when its events aren't loaded, and skips unsent ones", async () => {
    const send = vi.fn(async () => ({}));
    const c = { sendReadReceipt: send } as unknown as MatrixClient;
    const latest = ev("$latest", 500);
    await markRead(c, roomWith([ev("$a", 100), ev("~local", 900, "sending")], [{ events: [], replyToEvent: latest }]));
    expect(send).toHaveBeenCalledWith(latest, "m.read", true);
  });
});

describe("marking a room as unread", () => {
  const OLD = "com.famedly.marked_unread";
  const marked = (data: Record<string, boolean>) =>
    room({ getAccountData: (type: string) => (type in data ? { getContent: () => ({ unread: data[type] }) } : undefined), getLiveTimeline: () => ({ getEvents: () => [] }), getThreads: () => [] });
  const c = () => ({ setRoomAccountData: vi.fn(async () => ({})) });

  it("reads the mark, and the older form where there's no other", () => {
    expect(isMarkedUnread(marked({}))).toBe(false);
    expect(isMarkedUnread(marked({ "m.marked_unread": true }))).toBe(true);
    expect(isMarkedUnread(marked({ [OLD]: true }))).toBe(true);
    // Marked again since, in an app that only knows the old one.
    expect(isMarkedUnread(marked({ "m.marked_unread": false, [OLD]: true }))).toBe(true);
    expect(isMarkedUnread(marked({ "m.marked_unread": false, [OLD]: false }))).toBe(false);
  });

  it("clears both forms, and only what's there", async () => {
    const a = c();
    await setMarkedUnread(a as unknown as MatrixClient, marked({ "m.marked_unread": true, [OLD]: true }), false);
    expect(a.setRoomAccountData.mock.calls).toEqual([["!abc:hs.one", OLD, { unread: false }], ["!abc:hs.one", "m.marked_unread", { unread: false }]]);
    a.setRoomAccountData.mockClear();
    await setMarkedUnread(a as unknown as MatrixClient, marked({ [OLD]: true }), false);
    expect(a.setRoomAccountData.mock.calls).toEqual([["!abc:hs.one", OLD, { unread: false }]]);
    const b = c();
    await setMarkedUnread(b as unknown as MatrixClient, marked({}), true);
    expect(b.setRoomAccountData.mock.calls).toEqual([["!abc:hs.one", "m.marked_unread", { unread: true }]]);
  });

  it("is over once the room is marked as read", async () => {
    const a = c();
    await markRead(a as unknown as MatrixClient, marked({ "m.marked_unread": true }));
    expect(a.setRoomAccountData).toHaveBeenCalledWith("!abc:hs.one", "m.marked_unread", { unread: false });
  });
});
