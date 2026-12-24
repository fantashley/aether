import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EventEmitter } from "events";
import { ClientEvent, createClient, MatrixEvent, MatrixEventEvent, RoomEvent, SyncState, type MatrixClient, type Room } from "matrix-js-sdk";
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
  } as unknown as Room;
  const live = (e: MatrixEvent, data = { liveEvent: true }) => client.emit(RoomEvent.Timeline, e, room, false, false, data as never);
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
    const synced = (e: MatrixEvent) => w.client.emit(ClientEvent.Event, e);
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
