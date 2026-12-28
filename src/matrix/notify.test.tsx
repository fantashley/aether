import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EventEmitter } from "events";
import { ClientEvent, createClient, FeatureSupport, MatrixEvent, MatrixEventEvent, Room, RoomEvent, SyncState, Thread, type MatrixClient } from "matrix-js-sdk";
import { setNotifications, shouldNotify, watchNotifications } from "./notify";
import { showingThread } from "./threads";
import { NotificationSetting } from "../components/NotificationsPanel";

const ME = "@me:hs";
const NOW = 1_800_000_000_000;

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(
    public title: string,
    public opts: NotificationOptions,
  ) {
    FakeNotification.shown.push(this);
  }
}

beforeEach(() => {
  FakeNotification.permission = "granted";
  FakeNotification.shown = [];
  vi.stubGlobal("Notification", FakeNotification);
  localStorage.setItem("aether.notifications", "on");
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

function msg(opts: { sender?: string; ts?: number; body?: string; id?: string } = {}) {
  return new MatrixEvent({
    type: "m.room.message",
    content: { msgtype: "m.text", body: opts.body ?? "hello" },
    sender: opts.sender ?? "@bob:hs",
    event_id: opts.id ?? "$1",
    room_id: "!r",
    origin_server_ts: opts.ts ?? NOW - 1000,
  });
}

function world(opts: { notify?: boolean; membership?: string; members?: number } = {}) {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    getUserId: () => ME,
    getSyncState: vi.fn(() => SyncState.Syncing),
    getPushActionsForEvent: vi.fn(() => ({ notify: opts.notify ?? true, tweaks: {} })),
  }) as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    name: "Lounge",
    getMyMembership: () => opts.membership ?? "join",
    getMember: () => ({ name: "Bob" }),
    getJoinedMemberCount: () => opts.members ?? 5,
    hasUserReadEvent: () => false,
  } as unknown as Room;
  /** As a sync brings a message: in the timeline, then the sync is done. */
  const live = (e: MatrixEvent, data = { liveEvent: true }) => {
    client.emit(RoomEvent.Timeline, e, room, false, false, data as never);
    client.emit(ClientEvent.Sync, client.getSyncState()!, SyncState.Syncing);
  };
  return { client, room, live };
}

describe("what notifies", () => {
  it("follows push rules, for others' recent messages in rooms you're in", () => {
    const { client, room } = world();
    expect(shouldNotify(client, msg(), room)).toBe(true);
    expect(shouldNotify(client, msg({ sender: ME }), room)).toBe(false);
    expect(shouldNotify(client, msg({ ts: NOW - 10 * 60_000 }), room)).toBe(false);
    expect(shouldNotify(world({ notify: false }).client, msg(), room)).toBe(false);
    const invited = world({ membership: "invite" });
    expect(shouldNotify(invited.client, msg(), invited.room)).toBe(false);
  });
});

describe("a call", () => {
  const BOB = "@bob:hs", SLOT = "m.call#ROOM", STICKY = "msc4354_sticky_key";
  const RING = "org.matrix.msc4075.rtc.notification", MEMBER = "org.matrix.msc3401.call.member";
  let n = 0;
  const raw = (type: string, sender: string, content: object, more: object = {}) => ({ type, sender, content, event_id: `$e${++n}`, room_id: "!r:hs", origin_server_ts: NOW - 1000, ...more });
  const ring = (content: object = {}, more: object = {}, sender = BOB) => raw(RING, sender, { slot_id: SLOT, "m.mentions": { room: true }, sender_ts: NOW - 1000, lifetime: 30_000, ...content }, more);
  const sticky = { msc4354_sticky: { duration_ms: 600_000 } };
  const joinCall = (user: string) =>
    raw(MEMBER, user, { application: "m.call", call_id: "", scope: "m.room", device_id: "D", expires: 9e6, focus_active: { type: "livekit", focus_selection: "oldest_membership" }, foci_preferred: [] }, { state_key: `_${user}_D_m.call` });
  const slot = (status: string) => raw("org.matrix.msc4143.rtc.slot", BOB, { status, application: { type: "m.call" } }, { state_key: SLOT });

  /** A real client and room, given events as a sync gives them: timeline, sticky, then each event. */
  async function calling(rules: object[] = [], members = 3) {
    const client = createClient({ baseUrl: "https://hs", userId: ME, deviceId: "D" });
    const room = new Room("!r:hs", client, ME);
    client.store.storeRoom(room);
    client.pushRules = { global: { override: rules } } as never;
    vi.spyOn(client, "getSyncState").mockReturnValue(SyncState.Syncing);
    const viewing = { now: false };
    const stop = watchNotifications(client, { isViewing: () => viewing.now, onOpen: () => {} });
    const sync = async (...events: object[]) => {
      const all = events.map((e) => (e instanceof MatrixEvent ? e : new MatrixEvent(e as never)));
      room.currentState.setStateEvents(all.filter((e) => e.isState()));
      await room.addLiveEvents(all.filter((e) => !e.isState() && !("outside" in e.event)), { addToState: false });
      room._unstable_addStickyEvents(all.filter((e) => e.unstableStickyInfo));
      for (const e of all) client.emit(ClientEvent.Event, e);
      client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
      await new Promise((ok) => setTimeout(ok, 5));
      return FakeNotification.shown.map((x) => x.opts.body);
    };
    const people = [ME, BOB, "@cy:hs"].slice(0, members);
    await sync(
      raw("m.room.create", BOB, { room_version: "10" }, { state_key: "" }),
      ...people.map((u) => raw("m.room.member", u, { membership: "join", displayname: u === BOB ? "Bob" : u }, { state_key: u })),
      raw("m.room.power_levels", ME, { users: { [ME]: 100, [BOB]: 50 } }, { state_key: "" }),
      raw("m.room.name", ME, { name: "Lounge" }, { state_key: "" }),
    );
    room.updateMyMembership("join");
    room.recalculate();
    return { client, room, sync, stop, viewing };
  }
  /** What's shown for one notice, with what comes along in its sync. */
  const shows = async (notice: object, along: object[] = [], rules?: object[]) => {
    FakeNotification.shown = [];
    const w = await calling(rules);
    const bodies = await w.sync(notice, ...along);
    w.stop();
    return bodies.length === 1;
  };

  it("isn't closed by reading it, whether before it shows or after: only answering does", async () => {
    const w = await calling();
    const call = ring();
    const read = () => w.room.addReceipt(new MatrixEvent({ type: "m.receipt", room_id: "!r:hs", content: { [call.event_id]: { "m.read": { [ME]: { ts: NOW } } } } }));
    w.room.on(RoomEvent.Receipt, (...args) => void w.client.emit(RoomEvent.Receipt, ...args));
    expect(await w.sync(call)).toHaveLength(1);
    read();
    expect(w.room.hasUserReadEvent(ME, call.event_id)).toBe(true);
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
    await w.sync(joinCall(ME));
    expect(FakeNotification.shown[0].close).toHaveBeenCalled();
    w.stop();
  });

  it("notifies when it's for you, by name or as everyone", async () => {
    expect(await shows(ring())).toBe(true);
    expect(FakeNotification.shown[0]).toMatchObject({ title: "Lounge", opts: { body: "Bob started a call" } });
    const other = "@cy:hs"; // May not mention everyone.
    expect(await shows(ring({ "m.mentions": { user_ids: [ME] } }, {}, other))).toBe(true);
    expect(await shows(ring({}, {}, other))).toBe(false);
    expect(await shows(ring({ "m.mentions": { user_ids: [other] } }))).toBe(false);
    expect(await shows(ring({ "m.mentions": "junk" }))).toBe(false);
    expect(await shows(ring({}, {}, ME))).toBe(false);
  });

  it("only while it rings, and only if it says how long that is", async () => {
    expect(await shows(ring({ sender_ts: NOW - 40_000 }))).toBe(false);
    expect(await shows(ring({ sender_ts: NOW - 119_000, lifetime: 9e9 }))).toBe(true);
    for (const bad of [{ sender_ts: "x" }, { lifetime: undefined }, { lifetime: -5 }, { lifetime: 1.5 }]) expect(await shows(ring(bad)), JSON.stringify(bad)).toBe(false);
  });

  it("not once you've joined or declined on another device, even in the same sync", async () => {
    expect(await shows(ring(), [joinCall(BOB)])).toBe(true);
    expect(await shows(ring(), [joinCall(BOB), joinCall(ME)])).toBe(false);
    const rtcJoin = raw("m.rtc.member", ME, { slot_id: SLOT, [STICKY]: "k", application: { type: "m.call" }, member: { user_id: ME, device_id: "D", id: "k", membership: "join" }, transports: { published: [], can_subscribe: [] } }, sticky);
    expect(await shows(ring(), [rtcJoin, slot("open")])).toBe(false);
    const call = ring();
    const declined = raw("org.matrix.msc4310.rtc.decline", ME, { "m.relates_to": { rel_type: "m.reference", event_id: call.event_id }, [STICKY]: call.event_id }, sticky);
    expect(await shows(call, [declined])).toBe(false);
  });

  it("not if it was taken back, followed by another, or its call is closed", async () => {
    const kept = { [STICKY]: SLOT };
    expect(await shows(ring(kept, sticky))).toBe(true);
    expect(await shows(ring(kept, sticky), [raw(RING, BOB, kept, { ...sticky, origin_server_ts: NOW })])).toBe(false);
    expect(await shows(ring(kept, sticky), [ring(kept, { ...sticky, origin_server_ts: NOW })])).toBe(true); // The later one, once.
    expect(await shows(ring(), [slot("open")])).toBe(true);
    expect(await shows(ring(), [slot("closed")])).toBe(false);
  });

  it("is told from outside the conversation too, after a gap, and once", async () => {
    const w = await calling();
    const event = new MatrixEvent({ ...ring({ [STICKY]: SLOT }, sticky), outside: true } as never);
    expect(await w.sync(event)).toEqual(["Bob started a call"]);
    expect(w.room.getLiveTimeline().getEvents()).not.toContain(event);
    w.client.emit(ClientEvent.Event, event);
    await new Promise((ok) => setTimeout(ok, 5));
    expect(FakeNotification.shown).toHaveLength(1);
    w.stop();
  });

  it("follows the push rules that turn a room off, whatever their form, and no others", async () => {
    const off = (conditions: object[], more: object = {}) => [{ rule_id: "x", enabled: true, default: false, actions: [], conditions, ...more }];
    const here = { kind: "event_match", key: "room_id", pattern: "!r:hs" };
    expect(await shows(ring(), [], off([here]))).toBe(false);
    expect(await shows(ring(), [], off([{ kind: "event_property_is", key: "room_id", value: "!r:hs" }]))).toBe(false);
    expect(await shows(ring(), [], off([], { rule_id: ".m.rule.master" }))).toBe(false);
    expect(await shows(ring(), [], off([here], { enabled: false }))).toBe(true);
    expect(await shows(ring(), [], off([here, { kind: "event_match", key: "type", pattern: "m.room.message" }]))).toBe(true);
    expect(await shows(ring(), [], off([here, { kind: "event_match", key: "sender", pattern: "@cy:hs" }]))).toBe(true);
  });

  it("asks again after looking up a name: it may have been answered meanwhile", async () => {
    for (const answered of [false, true]) {
      FakeNotification.shown = [];
      const w = await calling([], 2);
      w.room.currentState.setStateEvents([new MatrixEvent(raw("m.room.name", ME, {}, { state_key: "" }) as never), new MatrixEvent(raw("m.room.member", BOB, { membership: "join" }, { state_key: BOB }) as never)]);
      w.room.recalculate();
      let name!: (p: object) => void;
      vi.spyOn(w.client, "getProfileInfo").mockReturnValue(new Promise((ok) => (name = ok)) as never);
      expect(await w.sync(ring())).toEqual([]);
      if (answered) await w.sync(joinCall(ME));
      name({ displayname: "Bobby" });
      await new Promise((ok) => setTimeout(ok, 5));
      expect(FakeNotification.shown.map((x) => [x.title, x.opts.body])).toEqual(answered ? [] : [["Bobby", "Calling you"]]);
      w.stop();
    }
  });

  /** An encrypted event, readable once `read` is called. */
  function sealed(w: { client: MatrixClient }, event: { type: string; content: object }, more: object = {}, keyless = false) {
    const { type, content, ...rest } = event;
    const sealedEvent = new MatrixEvent({ ...rest, ...more, type: "m.room.encrypted", content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "x" } } as never);
    let read!: () => void;
    const key = new Promise<void>((ok) => (read = ok));
    keys.set(sealedEvent, key.then(() => ({ clearEvent: { type, content } })));
    vi.spyOn(w.client, "decryptEventIfNeeded").mockImplementation(async (e) => {
      if (e.shouldAttemptDecryption()) return e.attemptDecryption({ decryptEvent: (x: MatrixEvent) => keys.get(x) } as never);
      if (e.isBeingDecrypted()) return e.getDecryptionPromise()!;
    });
    // Its key is late: the first try fails, and the SDK tries again once it's here.
    if (keyless) {
      keys.set(sealedEvent, Promise.reject(new Error("no key")));
      read = () => {
        keys.set(sealedEvent, Promise.resolve({ clearEvent: { type, content } }));
        void sealedEvent.attemptDecryption({ decryptEvent: (x: MatrixEvent) => keys.get(x) } as never, { isRetry: true });
      };
    }
    return { event: sealedEvent, read };
  }
  const keys = new WeakMap<MatrixEvent, Promise<object>>();
  const tick = (ms = 5) => new Promise((ok) => setTimeout(ok, ms));
  const bodies = () => FakeNotification.shown.map((x) => x.opts.body);

  it("waits to read what came with it, where that's encrypted", async () => {
    const kept = { [STICKY]: SLOT };
    const later = { ...sticky, origin_server_ts: NOW };
    const join = () => raw("m.rtc.member", ME, { slot_id: SLOT, [STICKY]: "k", application: { type: "m.call" }, member: { user_id: ME, device_id: "D", id: "k", membership: "join" }, transports: { published: [], can_subscribe: [] } }, sticky);
    const decline = (id: string, extra: object) => raw("org.matrix.msc4310.rtc.decline", ME, { "m.relates_to": { rel_type: "m.reference", event_id: id }, [STICKY]: id }, extra);
    const cases: [string, (id: string) => { type: string; content: object }, number][] = [
      ["a join", join, 0],
      ["taken back", () => raw(RING, BOB, kept, later), 0],
      ["declined", (id) => decline(id, sticky), 0],
      ["something else", () => raw("m.room.message", BOB, { msgtype: "m.text", body: "hi" }, sticky), 1],
    ];
    for (const [name, make, count, keyless] of cases.flatMap((c) => [[...c, false], [...c, true]] as const)) {
      FakeNotification.shown = [];
      const w = await calling();
      const notice = ring(kept, sticky);
      const call = sealed(w, notice), other = sealed(w, make(notice.event_id), {}, keyless);
      await w.sync(call.event, other.event);
      call.read();
      await tick(120);
      expect(bodies(), name).toEqual([]); // Not decided yet.
      other.read();
      await tick(120);
      expect(bodies().filter((b) => b === "Bob started a call"), name).toHaveLength(count);
      w.stop();
    }
  });

  it("rings anyway if something stays unreadable, and stops if that turns out to end it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (const [sender, ends] of [[ME, true], ["@cy:hs", false]] as const) {
        FakeNotification.shown = [];
        const started = calling();
        await vi.advanceTimersByTimeAsync(20);
        const w = await started;
        const call = sealed(w, ring({ [STICKY]: SLOT }, sticky));
        const join = raw("m.rtc.member", sender, { slot_id: SLOT, [STICKY]: "k", application: { type: "m.call" }, member: { user_id: sender, device_id: "D", id: "k", membership: "join" }, transports: { published: [], can_subscribe: [] } }, sticky);
        const other = sealed(w, join, {}, true);
        call.read();
        void w.sync(call.event, other.event);
        await vi.advanceTimersByTimeAsync(1000);
        // Someone else's unreadable event says nothing about your part in it.
        expect(bodies()).toHaveLength(ends ? 0 : 1);
        await vi.advanceTimersByTimeAsync(2500);
        expect(bodies()).toEqual(["Bob started a call"]);
        other.read();
        await vi.advanceTimersByTimeAsync(20);
        expect(FakeNotification.shown[0].close).toHaveBeenCalledTimes(ends ? 1 : 0);
        w.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops once you've answered elsewhere, but stays if you missed it", async () => {
    for (const missed of [false, true]) {
      FakeNotification.shown = [];
      vi.spyOn(Date, "now").mockReturnValue(NOW);
      const w = await calling();
      await w.sync(ring());
      await w.sync(joinCall(BOB));
      expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
      if (missed) vi.spyOn(Date, "now").mockReturnValue(NOW + 60_000);
      await w.sync(joinCall(ME));
      expect(FakeNotification.shown[0].close).toHaveBeenCalledTimes(missed ? 0 : 1);
      w.stop();
    }
  });

  it("rings for two minutes at most, whatever it says", async () => {
    const long = ring({ lifetime: 3_600_000 });
    const w = await calling();
    expect(await w.sync(long)).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(NOW + 2 * 60_000);
    await w.sync(joinCall(ME)); // Too late: you missed it.
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
    w.stop();
    expect(await shows(ring({ lifetime: 3_600_000 }))).toBe(false);
  });

  it("closes when the caller deletes it", async () => {
    const w = await calling();
    const call = new MatrixEvent(ring() as never);
    expect(await w.sync(call)).toHaveLength(1);
    const redaction = new MatrixEvent(raw("m.room.redaction", BOB, { redacts: call.getId() }, { redacts: call.getId() }) as never);
    call.makeRedacted(redaction, w.room);
    await w.sync(redaction);
    expect(FakeNotification.shown[0].close).toHaveBeenCalled();
    w.stop();
  });

  it("doesn't replace a newer message's notification when it's decrypted late", async () => {
    const w = await calling();
    vi.spyOn(w.client, "getPushActionsForEvent").mockReturnValue({ notify: true, tweaks: {} } as never);
    const call = sealed(w, ring({ [STICKY]: SLOT }, sticky), { outside: true });
    await w.sync(call.event);
    const message = new MatrixEvent(raw("m.room.message", BOB, { msgtype: "m.text", body: "hi" }) as never);
    w.client.emit(RoomEvent.Timeline, message, w.room, false, false, { liveEvent: true } as never);
    w.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    await tick();
    expect(bodies()).toEqual(["Bob: hi"]);
    call.read();
    await tick(120);
    expect(bodies()).toEqual(["Bob: hi"]);
    w.stop();
  });

  it("nor when it comes again before it's decrypted, as sticky events do", async () => {
    const w = await calling();
    vi.spyOn(w.client, "getPushActionsForEvent").mockReturnValue({ notify: true, tweaks: {} } as never);
    const call = sealed(w, ring({ [STICKY]: SLOT }, sticky), { outside: true });
    await w.sync(call.event);
    const message = new MatrixEvent(raw("m.room.message", BOB, { msgtype: "m.text", body: "hi" }) as never);
    w.client.emit(RoomEvent.Timeline, message, w.room, false, false, { liveEvent: true } as never);
    await w.sync();
    expect(bodies()).toEqual(["Bob: hi"]);
    await w.sync(call.event);
    call.read();
    await tick(120);
    expect(bodies()).toEqual(["Bob: hi"]);
    w.stop();
  });

  it("closes once answered, though the sync that says so isn't done", async () => {
    const w = await calling();
    expect(await w.sync(ring())).toHaveLength(1);
    const answer = new MatrixEvent(joinCall(ME) as never);
    w.room.currentState.setStateEvents([answer]);
    w.client.emit(ClientEvent.Event, answer); // Other rooms' events are still to come.
    await tick();
    expect(FakeNotification.shown[0].close).toHaveBeenCalled();
    w.stop();
  });

  it("not while you're looking at the room", async () => {
    const w = await calling();
    w.viewing.now = true;
    expect(await w.sync(ring())).toEqual([]);
    w.stop();
  });
});

describe("watching", () => {
  function oneToOne(profile: Promise<{ displayname?: string }>) {
    const w = world({ members: 2 });
    Object.assign(w.client, { getProfileInfo: vi.fn(() => profile) });
    Object.assign(w.room, {
      name: "@friend:hs",
      myUserId: ME,
      currentState: { getStateEvents: () => null },
      getCanonicalAlias: () => null,
      getInvitedAndJoinedMemberCount: () => 2,
      guessDMUserId: () => "@friend:hs",
      getMember: () => null,
    });
    return w;
  }

  it("names a 1:1 for the person, waiting for their name to be looked up", async () => {
    let answer!: (p: { displayname: string }) => void;
    const w = oneToOne(new Promise((ok) => (answer = ok)));
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg({ sender: "@friend:hs" }));
    expect(FakeNotification.shown).toHaveLength(0);
    answer({ displayname: "Friend" });
    await waitFor(() => expect(FakeNotification.shown).toHaveLength(1));
    expect(FakeNotification.shown[0].title).toBe("Friend");
    stop();
  });

  it("drops it if you open the room while the name is being looked up", async () => {
    let answer!: (p: { displayname: string }) => void;
    const w = oneToOne(new Promise((ok) => (answer = ok)));
    let viewing = false;
    const stop = watchNotifications(w.client, { isViewing: () => viewing, onOpen: () => {} });
    w.live(msg({ sender: "@friend:hs", id: "$x" }));
    viewing = true;
    answer({ displayname: "Friend" });
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeNotification.shown).toHaveLength(0);
    stop();
  });

  it("never lets an older message's notification, still waiting for the name, replace a newer one's", async () => {
    let answer!: (p: { displayname: string }) => void;
    const w = oneToOne(new Promise((ok) => (answer = ok)));
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg({ sender: "@friend:hs", id: "$old", body: "older", ts: NOW - 2000 }));
    // Their member event loads: the next message's name is ready at once.
    Object.assign(w.room, { getMember: () => ({ rawDisplayName: "Friend", name: "Friend" }) });
    w.live(msg({ sender: "@friend:hs", id: "$new", body: "newer", ts: NOW - 1000 }));
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual(["newer"]);
    answer({ displayname: "Friend" });
    await new Promise((r) => setTimeout(r, 0));
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual(["newer"]);
    stop();
  });

  it("orders by arrival, so a message dated in the future doesn't silence the room", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    // From a server whose clock is a day ahead.
    w.live(msg({ id: "$ahead", body: "from tomorrow", ts: NOW + 86_400_000 }));
    w.live(msg({ id: "$now", body: "now", ts: NOW - 1000 }));
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual(["Bob: from tomorrow", "Bob: now"]);
    stop();
  });

  it("never lets an earlier message that decrypts late replace a later one", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    const first = msg({ id: "$first", body: "first" });
    let decrypting = true;
    Object.assign(first, { isBeingDecrypted: () => decrypting });
    w.live(first);
    w.live(msg({ id: "$second", body: "second" }));
    decrypting = false;
    first.emit(MatrixEventEvent.Decrypted, first);
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual(["Bob: second"]);
    stop();
  });

  it("shows one, named for the room and sender, and opens the room when clicked", () => {
    const w = world();
    const onOpen = vi.fn();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen });
    w.live(msg());
    w.live(msg()); // The same event again.
    expect(FakeNotification.shown).toHaveLength(1);
    const n = FakeNotification.shown[0];
    expect(n.title).toBe("Lounge");
    expect(n.opts).toMatchObject({ body: "Bob: hello", tag: "!r" });
    n.onclick!();
    expect(onOpen).toHaveBeenCalledWith({ roomId: "!r" });
    stop();
  });

  it("stays quiet while you're looking at that room, but not when the window is in the background", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: (id) => id === "!r", onOpen: () => {} });
    w.live(msg({ id: "$a" }));
    expect(FakeNotification.shown).toHaveLength(0);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    w.live(msg({ id: "$b" }));
    expect(FakeNotification.shown).toHaveLength(1);
    stop();
  });

  it("ignores history, the first sync, and everything when turned off", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg({ id: "$a" }), { liveEvent: false });
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Prepared);
    w.live(msg({ id: "$b" }));
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Syncing);
    localStorage.setItem("aether.notifications", "off");
    w.live(msg({ id: "$c" }));
    FakeNotification.permission = "denied";
    localStorage.setItem("aether.notifications", "on");
    w.live(msg({ id: "$d" }));
    expect(FakeNotification.shown).toHaveLength(0);
    stop();
  });

  it("waits for an encrypted message to decrypt, then asks the push rules", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    const e = msg();
    vi.spyOn(e, "shouldAttemptDecryption").mockReturnValue(true);
    w.live(e);
    expect(FakeNotification.shown).toHaveLength(0);
    e.emit(MatrixEventEvent.Decrypted, e);
    expect(FakeNotification.shown).toHaveLength(1);
    expect(w.client.getPushActionsForEvent).toHaveBeenCalledWith(e, true);
    stop();
  });

  it("waits through a failed decryption for the retry that works", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = world();
      const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
      // One that had already failed when it reached the timeline, and one that fails after.
      const early = msg({ id: "$early" });
      const failing = vi.spyOn(early, "isDecryptionFailure").mockReturnValue(true);
      w.live(early);
      const late = msg({ id: "$late" });
      vi.spyOn(late, "shouldAttemptDecryption").mockReturnValue(true);
      const lateFails = vi.spyOn(late, "isDecryptionFailure").mockReturnValue(false);
      w.live(late);
      lateFails.mockReturnValue(true);
      late.emit(MatrixEventEvent.Decrypted, late);
      early.emit(MatrixEventEvent.Decrypted, early);
      expect(FakeNotification.shown).toHaveLength(0);
      expect(w.client.getPushActionsForEvent).not.toHaveBeenCalled();
      // The keys arrive.
      failing.mockReturnValue(false);
      lateFails.mockReturnValue(false);
      early.emit(MatrixEventEvent.Decrypted, early);
      late.emit(MatrixEventEvent.Decrypted, late);
      expect(FakeNotification.shown).toHaveLength(2);
      expect(early.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting once a message is too old, or when it stops", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = world();
      const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
      const old = msg({ id: "$old" });
      vi.spyOn(old, "isDecryptionFailure").mockReturnValue(true);
      w.live(old);
      expect(old.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
      vi.advanceTimersByTime(5 * 60_000);
      expect(old.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
      const pending = msg({ id: "$pending" });
      vi.spyOn(pending, "isDecryptionFailure").mockReturnValue(true);
      w.live(pending);
      stop();
      expect(pending.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops, closing what it showed", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg());
    stop();
    expect(FakeNotification.shown[0].close).toHaveBeenCalled();
    w.live(msg({ id: "$later" }));
    expect(FakeNotification.shown).toHaveLength(1);
  });
});

describe("once read", () => {
  const BOB = "@bob:hs";
  /** A real client and room, which knows what you've read from receipts as they come from the server. */
  async function reading() {
    const client = createClient({ baseUrl: "https://hs", userId: ME, deviceId: "D" });
    const room = new Room("!r", client, ME);
    client.store.storeRoom(room);
    vi.spyOn(client, "getSyncState").mockReturnValue(SyncState.Syncing);
    vi.spyOn(client, "getPushActionsForEvent").mockReturnValue({ notify: true, tweaks: {} } as never);
    // As the SDK's sync passes on what a room says.
    room.on(RoomEvent.Timeline, (...args) => void client.emit(RoomEvent.Timeline, ...args));
    room.on(RoomEvent.Receipt, (...args) => void client.emit(RoomEvent.Receipt, ...args));
    room.updateMyMembership("join");
    const add = (...ids: string[]) => room.addLiveEvents(ids.map((id) => msg({ id })), { addToState: false });
    const synced = () => void client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    const arrive = async (...ids: string[]) => {
      await add(...ids);
      synced();
    };
    const read = (id: string, by = ME, type = "m.read", more: object = {}) =>
      room.addReceipt(new MatrixEvent({ type: "m.receipt", room_id: "!r", content: { [id]: { [type]: { [by]: { ts: NOW, ...more } } } } }));
    const stop = watchNotifications(client, { isViewing: () => false, onOpen: () => {} });
    return { client, room, add, synced, arrive, read, stop };
  }

  it.each(["m.read", "m.read.private"])("on another device (%s), a message's notification closes", async (type) => {
    const w = await reading();
    await w.arrive("$1");
    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
    w.read("$1", ME, type, { thread_id: "main" });
    expect(FakeNotification.shown[0].close).toHaveBeenCalledOnce();
    w.stop();
  });

  it("stays while it's only others who read it, or you've read only what came before", async () => {
    const w = await reading();
    await w.arrive("$1");
    FakeNotification.shown[0].onclose!(); // The next one replaces it.
    await w.arrive("$2");
    expect(FakeNotification.shown).toHaveLength(2);
    w.read("$2", BOB);
    w.read("$1");
    expect(FakeNotification.shown[1].close).not.toHaveBeenCalled();
    w.read("$2");
    expect(FakeNotification.shown[1].close).toHaveBeenCalledOnce();
    w.stop();
  });

  it("is never shown for a message that comes with your receipt, in one sync", async () => {
    const w = await reading();
    await w.add("$1", "$2");
    w.read("$1");
    w.synced();
    expect(FakeNotification.shown.map((n) => n.opts.body)).toHaveLength(1); // $2's.
    await w.add("$3");
    w.read("$3");
    w.synced();
    expect(FakeNotification.shown).toHaveLength(1);
    w.stop();
  });

  it("closes a thread reply's when the receipt came while the thread was loading", async () => {
    const w = await reading();
    vi.spyOn(w.client, "supportsThreads").mockReturnValue(true);
    vi.spyOn(w.client, "fetchRoomEvent").mockResolvedValue(msg({ id: "$root" }).event);
    // Only a server that knows threads has them loaded from it.
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    onTestFinished(() => void (Thread.hasServerSideSupport = support));
    let loaded!: () => void;
    const loading = new Promise<void>((ok) => (loaded = ok));
    const paginate = vi.spyOn(w.client, "paginateEventTimeline").mockImplementation(async (timeline) => {
      await loading;
      timeline.getTimelineSet().addEventsToTimeline([reply], true, false, timeline, null);
      return false;
    });
    const raw = {
      type: "m.room.message",
      content: { msgtype: "m.text", body: "in a thread", "m.relates_to": { rel_type: "m.thread", event_id: "$root" } },
      sender: BOB,
      event_id: "$reply",
      room_id: "!r",
      origin_server_ts: NOW - 1000,
    };
    const reply = new MatrixEvent(raw);
    const thread = w.room.createThread("$root", undefined, [reply], false); // Its root isn't loaded.
    w.client.emit(ClientEvent.Event, reply);
    w.synced();
    expect(FakeNotification.shown).toHaveLength(1);
    await vi.waitFor(() => expect(paginate).toHaveBeenCalled());
    expect(thread.timeline).toHaveLength(0); // Being loaded: the reply isn't there now.
    w.read("$reply", ME, "m.read", { thread_id: "$root" });
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
    loaded();
    await vi.waitFor(() => expect(FakeNotification.shown[0].close).toHaveBeenCalledOnce());
    w.stop();
  });

  it("isn't shown if you read it while the person's name was being looked up", async () => {
    const w = await reading();
    let answer!: (p: { displayname: string }) => void;
    vi.spyOn(w.client, "getProfileInfo").mockReturnValue(new Promise((ok) => (answer = ok)) as never);
    Object.assign(w.room, { name: BOB, guessDMUserId: () => BOB, getInvitedAndJoinedMemberCount: () => 2, getJoinedMemberCount: () => 2, getMember: () => null });
    await w.arrive("$1");
    expect(w.client.getProfileInfo).toHaveBeenCalled(); // Waiting for the name.
    w.read("$1");
    answer({ displayname: "Bob" });
    await new Promise((ok) => setTimeout(ok, 0));
    expect(FakeNotification.shown).toHaveLength(0);
    w.stop();
  });

  it("isn't troubled by a receipt that makes no sense", async () => {
    const w = await reading();
    await w.arrive("$1");
    for (const content of [{ $1: null }, { $1: { "m.read": null } }, { $1: { "m.read": "junk" } }])
      expect(() => w.client.emit(RoomEvent.Receipt, new MatrixEvent({ type: "m.receipt", room_id: "!r", content } as never), w.room)).not.toThrow();
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
    w.stop();
  });

  it("stops listening when it stops", async () => {
    const w = await reading();
    await w.arrive("$1");
    w.stop();
    FakeNotification.shown[0].close.mockClear();
    w.read("$1");
    expect(FakeNotification.shown[0].close).not.toHaveBeenCalled();
  });
});

describe("the setting", () => {
  it("asks the browser once, and stays off if refused", async () => {
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockResolvedValueOnce("denied");
    expect(await setNotifications(true)).toBe(false);
    expect(localStorage.getItem("aether.notifications")).toBe("off");
  });

  it("says how to allow them when the browser refuses, and still does when reopened", async () => {
    localStorage.clear();
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockImplementationOnce(async () => {
      FakeNotification.permission = "denied";
      return "denied";
    });
    const { unmount } = render(<NotificationSetting />);
    const box = screen.getByRole("checkbox");
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByText(/blocks notifications/)).toBeTruthy());
    expect((box as HTMLInputElement).checked).toBe(false);
    unmount();
    render(<NotificationSetting />);
    expect(screen.getByText(/blocks notifications/)).toBeTruthy();
  });
});

describe("a browser that can't show them from the page", () => {
  it("keeps the timeline going, and says they're unavailable", async () => {
    vi.resetModules();
    const fresh = await import("./notify");
    class Throwing extends FakeNotification {
      constructor(title: string, opts: NotificationOptions) {
        super(title, opts);
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
    }
    vi.stubGlobal("Notification", Throwing);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = world();
    const after = vi.fn();
    const stop = fresh.watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.client.on(RoomEvent.Timeline, after);
    expect(() => w.live(msg({ id: "$a" }))).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(fresh.notificationsSupported()).toBe(false);
    expect(fresh.notificationsOn()).toBe(false);
    w.live(msg({ id: "$b" }));
    expect(after).toHaveBeenCalledTimes(2);
    expect(FakeNotification.shown).toHaveLength(1);
    stop();
  });
});

describe("thread replies", () => {
  function reply(id: string) {
    return new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "in a thread", "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true } },
      sender: "@bob:hs",
      event_id: id,
      room_id: "!r",
      origin_server_ts: NOW - 1000,
    });
  }
  function threaded() {
    const w = world();
    Object.assign(w.client, { supportsThreads: () => true, getRoom: (id: string) => (id === "!r" ? w.room : null) });
    Object.assign(w.room, {
      eventShouldLiveIn: (e: MatrixEvent) =>
        e.threadRootId === "$root" ? { shouldLiveInRoom: false, shouldLiveInThread: true, threadId: "$root" } : { shouldLiveInRoom: true, shouldLiveInThread: false },
    });
    // As sync delivers them.
    const synced = (e: MatrixEvent) => {
      w.client.emit(ClientEvent.Event, e);
      w.client.emit(ClientEvent.Sync, w.client.getSyncState()!, SyncState.Syncing);
    };
    // As the thread's timeline takes them in: including old ones, when the thread is loaded.
    const threadTimeline = { getTimelineSet: () => ({ thread: { id: "$root" } }) };
    const inThread = (e: MatrixEvent) => w.client.emit(RoomEvent.Timeline, e, w.room, false, false, { liveEvent: true, timeline: threadTimeline } as never);
    return { ...w, synced, inThread };
  }

  it("notify as they arrive from sync, and open the reply when clicked", () => {
    const w = threaded();
    const onOpen = vi.fn();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen });
    w.synced(reply("$r1"));
    expect(FakeNotification.shown).toHaveLength(1);
    FakeNotification.shown[0].onclick!();
    expect(onOpen).toHaveBeenCalledWith({ roomId: "!r", eventId: "$r1" });
    stop();
  });

  it("don't notify when a thread takes in replies, as it does when loaded", () => {
    const w = threaded();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.inThread(reply("$old"));
    expect(FakeNotification.shown).toHaveLength(0);
    // Nor anything from sync that isn't a thread reply (the room's messages come from its timeline).
    w.synced(msg({ id: "$main" }));
    expect(FakeNotification.shown).toHaveLength(0);
    // Nor before the first sync is done.
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Prepared);
    w.synced(reply("$early"));
    expect(FakeNotification.shown).toHaveLength(0);
    stop();
  });

  it("notify while you look at the room, but not at the thread's latest replies", () => {
    const w = threaded();
    let atEnd = true;
    const stop = watchNotifications(w.client, { isViewing: (id) => id === "!r", onOpen: () => {} });
    w.synced(reply("$a"));
    expect(FakeNotification.shown).toHaveLength(1);
    const hide = showingThread("!r", "$root", () => atEnd);
    w.synced(reply("$b"));
    expect(FakeNotification.shown).toHaveLength(1);
    // Scrolled up in the thread: its new replies aren't on screen.
    atEnd = false;
    w.synced(reply("$c"));
    expect(FakeNotification.shown).toHaveLength(2);
    hide();
    stop();
  });

  it.each([
    ["before", ["Bob: hello", "Bob: in a thread"]],
    ["after", ["Bob: in a thread", "Bob: hello"]],
  ])("notify along with a message that came %s them in the same sync, in that order", (when, bodies) => {
    const w = threaded();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    const message = msg({ id: "$main" });
    const r = reply("$r");
    // As the SDK does: the room's timeline takes in its message first, wherever the reply came.
    w.client.emit(RoomEvent.Timeline, message, w.room, false, false, { liveEvent: true } as never);
    for (const e of when === "before" ? [message, r] : [r, message]) w.client.emit(ClientEvent.Event, e);
    w.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual(bodies);
    stop();
  });

  it("wait for an encrypted reply to decrypt", () => {
    const w = threaded();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    const e = reply("$enc");
    vi.spyOn(e, "shouldAttemptDecryption").mockReturnValue(true);
    w.synced(e);
    expect(FakeNotification.shown).toHaveLength(0);
    vi.mocked(e.shouldAttemptDecryption).mockReturnValue(false);
    e.emit(MatrixEventEvent.Decrypted, e);
    expect(FakeNotification.shown).toHaveLength(1);
    stop();
  });
});

describe("invites", () => {
  function invited(opts: { notify?: boolean; sender?: string } = {}) {
    const w = world({ notify: opts.notify });
    let membership = "invite";
    // As it comes from the server: without an ID or a time.
    const event = new MatrixEvent({ type: "m.room.member", state_key: ME, sender: opts.sender ?? "@bob:hs", room_id: "!r", content: { membership: "invite" } });
    Object.assign(w.room, {
      myUserId: ME,
      getMyMembership: () => membership,
      currentState: { getStateEvents: (type: string, key: string) => (type === "m.room.member" && key === ME ? event : null) },
    });
    Object.assign(w.client, { getRoom: (id: string) => (id === "!r" ? w.room : null) });
    const become = (m: string) => {
      membership = m;
      w.client.emit(RoomEvent.MyMembership, w.room, m);
    };
    const synced = async () => {
      w.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
      await new Promise((r) => setTimeout(r, 0));
    };
    return { ...w, become, synced };
  }

  it("notify once the sync that brought them is taken in, and open the invite when clicked", async () => {
    const w = invited();
    const onOpen = vi.fn();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen });
    w.become("invite");
    expect(FakeNotification.shown).toHaveLength(0);
    await w.synced();
    await w.synced();
    expect(FakeNotification.shown).toHaveLength(1);
    expect(FakeNotification.shown[0]).toMatchObject({ title: "Lounge", opts: { body: "Bob invited you" } });
    FakeNotification.shown[0].onclick!();
    expect(onOpen).toHaveBeenCalledWith({ roomId: "!r" });
    stop();
  });

  it("don't notify when push rules say not to, when notifications are off, or when answered in the same sync", async () => {
    const quiet = invited({ notify: false });
    const stopQuiet = watchNotifications(quiet.client, { isViewing: () => false, onOpen: () => {} });
    quiet.become("invite");
    await quiet.synced();
    stopQuiet();

    const answered = invited();
    const stopAnswered = watchNotifications(answered.client, { isViewing: () => false, onOpen: () => {} });
    answered.become("invite");
    answered.become("join");
    await answered.synced();
    stopAnswered();

    localStorage.setItem("aether.notifications", "off");
    const off = invited();
    const stopOff = watchNotifications(off.client, { isViewing: () => false, onOpen: () => {} });
    off.become("invite");
    await off.synced();
    stopOff();
    expect(FakeNotification.shown).toHaveLength(0);
  });

  /** `invited`, in a 1:1 whose person's name is still being looked up until `answer`. */
  function nameless() {
    const w = invited();
    let answer!: (p: { displayname: string }) => void;
    const profile = new Promise<{ displayname: string }>((r) => (answer = r));
    Object.assign(w.room, { name: "@bob:hs", getMember: () => null, getJoinedMemberCount: () => 1, getCanonicalAlias: () => null, getInvitedAndJoinedMemberCount: () => 2, guessDMUserId: () => "@bob:hs" });
    Object.assign(w.client, { getProfileInfo: vi.fn(() => profile) });
    return { ...w, answer: async () => (answer({ displayname: "Bob" }), void (await new Promise((r) => setTimeout(r, 0)))) };
  }

  it("notify once when one is withdrawn and sent again while the name is looked up", async () => {
    const w = nameless();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.become("invite");
    await w.synced();
    w.become("leave");
    await w.synced();
    w.become("invite");
    await w.synced();
    expect(FakeNotification.shown).toHaveLength(0); // Both were waiting for the name.
    await w.answer();
    expect(FakeNotification.shown).toHaveLength(1);
    stop();
  });

  it("aren't replaced by an older message that was waiting for the name", async () => {
    const w = nameless();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.become("join");
    w.live(msg());
    w.become("leave");
    w.become("invite");
    await w.synced();
    expect(FakeNotification.shown).toHaveLength(0);
    await w.answer();
    expect(FakeNotification.shown.map((n) => n.opts.body)).toEqual([expect.stringMatching(/invited you$/)]);
    stop();
  });

  it("don't notify for those already there when the app starts", async () => {
    const w = invited();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Prepared);
    w.become("invite");
    await w.synced();
    expect(FakeNotification.shown).toHaveLength(0);
    stop();
  });

  it("notify with the SDK's own sync and push rules, only for the one that arrives while running", async () => {
    const inviteTo = (id: string, name: string) => ({
      [id]: {
        invite_state: {
          events: [
            { type: "m.room.name", state_key: "", sender: "@bob:hs", content: { name } },
            { type: "m.room.member", state_key: "@bob:hs", sender: "@bob:hs", content: { membership: "join", displayname: "Bob" } },
            { type: "m.room.member", state_key: ME, sender: "@bob:hs", content: { membership: "invite" } },
          ],
        },
      },
    });
    // The spec's default rule, as servers send it.
    const inviteRule = {
      rule_id: ".m.rule.invite_for_me",
      default: true,
      enabled: true,
      conditions: [
        { kind: "event_match", key: "type", pattern: "m.room.member" },
        { kind: "event_match", key: "content.membership", pattern: "invite" },
        { kind: "event_match", key: "state_key", pattern: ME },
      ],
      actions: ["notify", { set_tweak: "sound", value: "default" }],
    };
    let syncs = 0;
    const json = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/versions")) return json({ versions: ["v1.11"] });
      if (path.endsWith("/pushrules/")) return json({ global: { override: [inviteRule] } });
      if (path.endsWith("/filter")) return json({ filter_id: "f" });
      if (path.endsWith("/sync")) {
        syncs++;
        if (syncs === 1) return json({ next_batch: "1", rooms: { invite: inviteTo("!old:hs", "Old") } });
        if (syncs === 2) return json({ next_batch: "2" });
        if (syncs === 3) return json({ next_batch: "3", rooms: { invite: inviteTo("!new:hs", "Lounge") } });
        return new Promise<Response>(() => {});
      }
      return json({});
    });
    const client = createClient({ baseUrl: "https://hs", userId: ME, accessToken: "t", deviceId: "D", fetchFn: fetchFn as typeof fetch });
    const stop = watchNotifications(client, { isViewing: () => false, onOpen: () => {} });
    await client.startClient();
    await waitFor(() => expect(FakeNotification.shown).toHaveLength(1));
    expect(FakeNotification.shown[0]).toMatchObject({ title: "Lounge", opts: { body: "Bob invited you" } });
    stop();
    client.stopClient();
  });
});
