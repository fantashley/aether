import { EventEmitter } from "events";
import { AutoDiscovery, MatrixError, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallDriver, callCapabilities, callServerKnown, callUrl, hasCallServer, hostCall, isDoneCalling, leaveCalls, mayCall } from "./callHost";

vi.hoisted(() => Object.assign(globalThis, { __ELEMENT_CALL_PATH__: "/element-call/1/" }));

const MEMBER = "org.matrix.msc3401.call.member";
const KEYS = "io.element.call.encryption_keys";
const ROOM = "!r:hs";

function fake(over: Record<string, unknown> = {}) {
  let n = 0;
  const client = Object.assign(new EventEmitter(), {
    baseUrl: "https://hs",
    clientRunning: true,
    getUserId: () => "@me:hs",
    getDeviceId: () => "DEV",
    getDomain: () => "hs",
    getAccountData: (): unknown => undefined,
    getRTCTransports: vi.fn(async () => [{ type: "livekit" }]),
    sendStateEvent: vi.fn(async () => ({ event_id: `$s${++n}` })),
    sendEvent: vi.fn(async () => ({ event_id: `$e${++n}` })),
    redactEvent: vi.fn(async () => ({ event_id: `$x${++n}` })),
    _unstable_sendStickyEvent: vi.fn(async () => ({ event_id: `$t${++n}` })),
    _unstable_sendStickyDelayedEvent: vi.fn(async () => ({ delay_id: `d${++n}` })),
    _unstable_sendDelayedStateEvent: vi.fn(async () => ({ delay_id: `d${++n}` })),
    _unstable_sendDelayedEvent: vi.fn(async () => ({ delay_id: `d${++n}` })),
    _unstable_cancelScheduledDelayedEvent: vi.fn(async () => {}),
    _unstable_sendScheduledDelayedEvent: vi.fn(async () => {}),
    queueToDevice: vi.fn(async () => {}),
    decryptEventIfNeeded: vi.fn(async () => {}),
    getCrypto: () => ({
      encryptToDeviceMessages: vi.fn(async (type: string, to: unknown, payload: unknown) => ({ type, to, payload })),
      getUserDeviceInfo: async () => new Map([["@ana:hs", new Map([["A1", {}], ["A2", {}]])]]),
    }),
    ...over,
  });
  const now = {};
  const room = { roomId: ROOM, getMyMembership: () => "join", loadMembersIfNeeded: async () => true, getLiveTimeline: () => ({ getState: () => now }), _unstable_getKeyedStickyEvent: vi.fn((): unknown => undefined) } as unknown as Room;
  return { client: client as unknown as MatrixClient, spies: client, room };
}

afterEach(() => vi.useRealTimers());

describe("finding a call server", () => {
  const unknown = () => Promise.reject(new MatrixError({ errcode: "M_UNRECOGNIZED" }, 404));

  it("asks the homeserver, then its older announcement", async () => {
    const raw = vi.spyOn(AutoDiscovery, "getRawClientConfig").mockResolvedValue({});
    expect(await hasCallServer(fake().client)).toBe(true);
    expect(raw).not.toHaveBeenCalled();
    const { client } = fake({ getRTCTransports: unknown });
    expect(await hasCallServer(client)).toBe(false);
    raw.mockResolvedValue({ "org.matrix.msc4143.rtc_foci": [{ type: "m.livekit" }] } as never);
    expect(await hasCallServer(client)).toBe(true);
  });

  it("asks once, and again if it couldn't tell or after a while", async () => {
    vi.useFakeTimers();
    vi.spyOn(AutoDiscovery, "getRawClientConfig").mockResolvedValue({});
    const ask = vi.fn(unknown).mockRejectedValueOnce(new Error("offline"));
    const { client } = fake({ getRTCTransports: ask });
    expect(await callServerKnown(client)).toBe(null);
    expect(await callServerKnown(client)).toBe(false);
    expect(await callServerKnown(client)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(11 * 60_000);
    ask.mockResolvedValue([{ type: "livekit" }] as never);
    expect(await callServerKnown(client)).toBe(true);
    vi.advanceTimersByTime(60 * 60_000);
    expect(await callServerKnown(client)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
  });
});

describe("the call's address", () => {
  const params = (url: string) => Object.fromEntries(new URLSearchParams(url.split("#?")[1]));
  const base = { widgetId: "w", scheme: "dark" };

  it("keeps who you are out of what's sent to the server", () => {
    const { client, room } = fake();
    const url = callUrl(client, room, { ...base, kind: "video", ongoing: false });
    expect(url.split("#")[0]).toBe(`${location.origin}/element-call/1/`);
    expect(params(url)).toMatchObject({ roomId: ROOM, userId: "@me:hs", deviceId: "DEV", intent: "start_call", skipLobby: "false", theme: "dark" });
  });

  it("rings a person at once, and shows the lobby otherwise", () => {
    const { client, room } = fake({ getAccountData: () => ({ getContent: () => ({ "@ana:hs": [ROOM] }) }) });
    expect(params(callUrl(client, room, { ...base, kind: "voice", ongoing: false }))).toMatchObject({ intent: "start_call_dm_voice", skipLobby: "true" });
    expect(params(callUrl(client, room, { ...base, kind: "video", ongoing: true }))).toMatchObject({ intent: "join_existing_dm", skipLobby: "false" });
  });
});

describe("what a call may do", () => {
  it("grants only what a call takes", async () => {
    const { client, room } = fake();
    const allowed = [`org.matrix.msc3819.receive.to_device:m.rtc.encryption_key`, "org.matrix.msc2762.receive.event:m.rtc.member", `org.matrix.msc2762.timeline:${ROOM}`, `org.matrix.msc2762.send.state_event:${MEMBER}#_@me:hs_DEV_m.call`, `org.matrix.msc3819.send.to_device:${KEYS}`];
    const refused = [
      "org.matrix.msc2762.timeline:*",
      "org.matrix.msc2762.receive.event:m.room.message",
      "org.matrix.msc2762.send.event:m.room.message",
      `org.matrix.msc2762.send.event:${KEYS}`,
      `org.matrix.msc2762.receive.event:${KEYS}`,
      `org.matrix.msc2762.send.state_event:${MEMBER}#_@ana:hs_X_m.call`,
      "org.matrix.msc2762.send.state_event:m.room.power_levels",
      "org.matrix.msc3819.receive.to_device:m.secret.send",
      "org.matrix.msc4039.upload_file",
    ];
    const got = await new CallDriver(client, room).validateCapabilities(new Set([...allowed, ...refused]));
    expect([...got]).toEqual(allowed);
    expect([...callCapabilities(ROOM, "@me:hs", "DEV")].filter((c) => /m\.room\.message|m\.room\.encrypted|:\*/.test(c))).toEqual([]);
  });

  it("stays in its room, and deletes only what it sent", async () => {
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    await expect(driver.sendEvent("m.reaction", {}, null, "!other:hs")).rejects.toThrow("own room");
    await expect(driver.readRoomState("!other:hs", "m.room.member", undefined)).rejects.toThrow("own room");
    await expect(driver.sendEvent("m.room.redaction", { redacts: "$someone" })).rejects.toThrow("only delete");
    const { eventId } = await driver.sendEvent("m.reaction", { hand: 1 });
    await driver.sendEvent("m.room.redaction", { redacts: eventId });
    expect(spies.redactEvent).toHaveBeenCalledExactlyOnceWith(ROOM, eventId);
    const other = { redacts: "$someone" };
    await expect(driver.sendStickyEvent(1000, "m.room.redaction", other)).rejects.toThrow("only send its own place");
    await expect(driver.sendDelayedEvent(1000, "m.room.redaction", other)).rejects.toThrow("left later");
    await expect(driver.sendDelayedStickyEvent(1000, 1000, "m.room.redaction", other)).rejects.toThrow("only send its own place");
  });

  it("changes only what it set to be sent later itself", async () => {
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    for (const change of ["cancelScheduledDelayedEvent", "restartScheduledDelayedEvent", "sendScheduledDelayedEvent"] as const) await expect(driver[change]("theirs")).rejects.toThrow("only change");
    await expect(driver.delegateRtcLivekitDelayedLeave({ url: "", room_id: ROOM, slot_id: "", member_id: "", delay_id: "theirs" })).rejects.toThrow("only change");
    const { delayId } = await driver.sendDelayedEvent(1000, MEMBER, {}, "a");
    await driver.cancelScheduledDelayedEvent(delayId);
    expect(spies._unstable_cancelScheduledDelayedEvent).toHaveBeenCalledExactlyOnceWith(delayId);
  });

  it("sends keys encrypted or not at all", async () => {
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    await expect(driver.sendToDevice(KEYS, false, { "@ana:hs": { A1: { room_id: ROOM } } })).rejects.toThrow("unencrypted");
    await expect(driver.sendToDevice(KEYS, true, { "@ana:hs": { A1: { room_id: ROOM }, A2: { room_id: "!other:hs" } } })).rejects.toThrow("own room");
    expect(spies.queueToDevice).not.toHaveBeenCalled();
    const [k1, k2] = [1, 2].map((k) => ({ room_id: ROOM, k }));
    await driver.sendToDevice(KEYS, true, { "@ana:hs": { "*": k1 }, "@bo:hs": { B1: k1, B2: k2 } });
    const sent = spies.queueToDevice.mock.calls.map((c) => (c as unknown[])[0]);
    expect(sent).toEqual([
      { type: KEYS, to: [{ userId: "@ana:hs", deviceId: "A1" }, { userId: "@ana:hs", deviceId: "A2" }, { userId: "@bo:hs", deviceId: "B1" }], payload: k1 },
      { type: KEYS, to: [{ userId: "@bo:hs", deviceId: "B2" }], payload: k2 },
    ]);
  });

  it("gives up a place in the call that was left behind, once", async () => {
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    await driver.sendEvent(MEMBER, { application: "m.call" }, "a");
    await driver.sendEvent(MEMBER, { application: "m.call" }, "b");
    await driver.sendEvent(MEMBER, {}, "a");
    spies.sendStateEvent.mockClear();
    await driver.tidy();
    await driver.tidy();
    expect(spies.sendStateEvent).toHaveBeenCalledExactlyOnceWith(ROOM, MEMBER, {}, "b");
  });
});

describe("giving up a place in a call", () => {
  const join = { application: "m.call" };
  const states = (spies: ReturnType<typeof fake>["spies"]) => (spies.sendStateEvent.mock.calls as unknown[][]).map((c) => c[2]);

  it("never overtakes joining, and stops joining after", async () => {
    let arrive = (_: { event_id: string }) => {};
    const { client, spies, room } = fake();
    spies.sendStateEvent.mockImplementationOnce(() => new Promise((r) => (arrive = r)));
    const driver = new CallDriver(client, room);
    const joining = driver.sendEvent(MEMBER, join, "a");
    await vi.waitFor(() => expect(states(spies)).toEqual([join]));
    const tidied = driver.tidy();
    await new Promise((r) => setTimeout(r, 5));
    expect(states(spies)).toEqual([join]);
    arrive({ event_id: "$j" });
    await Promise.all([joining, tidied]);
    expect(states(spies)).toEqual([join, {}]);
    await expect(driver.sendEvent(MEMBER, join, "a")).rejects.toThrow("over");
  });

  it("tries again when it fails, unless you've joined again since", async () => {
    vi.useFakeTimers();
    for (const again of [false, true]) {
      const { client, spies, room } = fake();
      const driver = new CallDriver(client, room);
      await driver.sendEvent(MEMBER, join, "a");
      spies.sendStateEvent.mockRejectedValueOnce(new Error("offline"));
      await driver.tidy();
      if (again) await new CallDriver(client, room).sendEvent(MEMBER, join, "a");
      await vi.advanceTimersByTimeAsync(5000);
      expect(states(spies)).toEqual(again ? [join, {}, join] : [join, {}, {}]);
    }
  });

  it("clears up after an ended call before the next one is joined", async () => {
    vi.useFakeTimers();
    const { client, spies, room } = fake();
    const log: string[] = [];
    const cancel = spies._unstable_cancelScheduledDelayedEvent as unknown as ReturnType<typeof vi.fn>;
    spies.sendStateEvent.mockImplementation((async (...a: unknown[]) => (log.push(Object.keys(a[2] as object).length ? "join" : "leave"), { event_id: "$" })) as never);
    const old = new CallDriver(client, room);
    await old.sendEvent(MEMBER, join, "a");
    const first = (await old.sendDelayedEvent(500, MEMBER, {}, "a")).delayId;
    // Another is still being set up as the call ends.
    let set = (_: { delay_id: string }) => {};
    spies._unstable_sendDelayedStateEvent.mockImplementationOnce(() => new Promise((r) => (set = r)));
    const late = old.sendDelayedEvent(500, MEMBER, {}, "a");
    await vi.advanceTimersByTimeAsync(0); // It's on its way.
    cancel.mockImplementation(async (id: string) => {
      log.push(`no ${id}`);
      throw new Error("offline");
    });
    const tidied = Promise.all([old.tidy(), old.tidy()]);
    const next = new CallDriver(client, room);
    const tooSoon = expect(next.sendEvent(MEMBER, join, "a")).rejects.toThrow("offline");
    set({ delay_id: "late" });
    await Promise.all([late, tidied, tooSoon]);
    expect(log).toEqual(["join", "leave", `no ${first}`, `no ${first}`]);
    log.length = 0;
    cancel.mockImplementation((id: string) => new Promise<void>((r) => setTimeout(() => (log.push(`off ${id}`), r()), 100)));
    const joined = next.sendEvent(MEMBER, join, "a");
    await vi.advanceTimersByTimeAsync(300);
    await joined;
    expect(log).toEqual([`off ${first}`, "off late", "join"]);
    await expect(old.sendDelayedEvent(500, MEMBER, {}, "a")).rejects.toThrow("over");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(log).toHaveLength(3);
  });

  it("keeps trying for as long as it takes, unless you're out of the room", async () => {
    vi.useFakeTimers();
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    await driver.sendEvent(MEMBER, join, "a");
    spies.sendStateEvent.mockRejectedValue(new Error("offline"));
    await driver.tidy();
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    const tries = states(spies).length;
    expect(tries).toBeGreaterThan(100);
    (room as unknown as { getMyMembership(): string }).getMyMembership = () => "leave";
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(states(spies)).toHaveLength(tries + 1);
  });

  it("takes what the server already sent for done, but not being refused", async () => {
    const { client, spies, room } = fake();
    const cancel = spies._unstable_cancelScheduledDelayedEvent as unknown as ReturnType<typeof vi.fn>;
    const old = new CallDriver(client, room);
    await old.sendEvent(MEMBER, join, "a");
    const { delayId } = await old.sendDelayedEvent(500, MEMBER, {}, "a");
    cancel.mockRejectedValue(new MatrixError({ errcode: "M_FORBIDDEN" }, 403));
    await old.tidy();
    const next = new CallDriver(client, room);
    await expect(next.sendEvent(MEMBER, join, "a")).rejects.toThrow();
    cancel.mockRejectedValue(new MatrixError({ errcode: "M_UNKNOWN" }, 409));
    await next.sendEvent(MEMBER, join, "a");
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenLastCalledWith(delayId);
    // The call hears of it, and it's not asked about again.
    const own = await next.sendDelayedEvent(500, MEMBER, {}, "a");
    await expect(next.cancelScheduledDelayedEvent(own.delayId)).rejects.toThrow();
    cancel.mockClear();
    await next.tidy();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("covers the newer kind of place, for this device only", async () => {
    const { client, spies, room } = fake();
    const driver = new CallDriver(client, room);
    const T = "m.rtc.member";
    const left = { slot_id: "s", member: { id: "k", membership: "leave" }, msc4354_sticky_key: "k" };
    const here = (device_id: string) => ({ ...left, member: { id: "k", membership: "join", user_id: "@me:hs", device_id } });
    await expect(driver.sendStickyEvent(1000, T, here("OTHER"))).rejects.toThrow("this device");
    await expect(driver.sendStickyEvent(1000, T, { ...here("DEV"), msc4354_sticky_key: "x" })).rejects.toThrow("own place");
    await expect(driver.sendDelayedStickyEvent(500, 1000, T, here("DEV"))).rejects.toThrow("left later");
    await expect(driver.sendDelayedEvent(500, MEMBER, join, "a")).rejects.toThrow("left later");
    await expect(driver.sendEvent(T, here("DEV"))).rejects.toThrow();
    const keyed = room._unstable_getKeyedStickyEvent as unknown as ReturnType<typeof vi.fn>;
    keyed.mockReturnValue({ getContent: () => here("OTHER") });
    await expect(driver.sendStickyEvent(1000, T, left)).rejects.toThrow("another device");
    await expect(driver.sendDelayedStickyEvent(500, 1000, T, left)).rejects.toThrow("another device");
    await expect(driver.sendStickyEvent(1000, T, here("DEV"))).rejects.toThrow("another device");
    expect(spies._unstable_sendStickyEvent).not.toHaveBeenCalled();
    keyed.mockReturnValue(undefined);
    const { delayId } = await driver.sendDelayedStickyEvent(500, 1000, T, left);
    await driver.sendStickyEvent(1000, T, here("DEV"));
    await driver.tidy();
    expect(spies._unstable_sendStickyEvent).toHaveBeenLastCalledWith(ROOM, 1000, null, T, left);
    expect(spies._unstable_cancelScheduledDelayedEvent).toHaveBeenCalledExactlyOnceWith(delayId);
    // Ringing is no place, but may be taken back.
    const ring = { notification_type: "ring", msc4354_sticky_key: "s" };
    spies._unstable_sendStickyEvent.mockResolvedValueOnce({ event_id: "$ring" });
    await driver.sendStickyEvent(1000, "org.matrix.msc4075.rtc.notification", ring);
    expect(spies._unstable_sendStickyEvent).toHaveBeenLastCalledWith(ROOM, 1000, null, "org.matrix.msc4075.rtc.notification", ring);
    await driver.sendEvent("m.room.redaction", { redacts: "$ring" });
    // Leaving by having the server send it now needs nothing more.
    const next = new CallDriver(client, room);
    await next.sendEvent(MEMBER, join, "a");
    await next.sendScheduledDelayedEvent((await next.sendDelayedEvent(500, MEMBER, {}, "a")).delayId);
    await next.tidy();
    expect(states(spies)).toEqual([join]);
  });
});

it("offers calls only where this device can be in one", () => {
  const { client, spies } = fake();
  const room = (encrypted: boolean, allowed = true) => ({ hasEncryptionStateEvent: () => encrypted, getLiveTimeline: () => ({ getState: () => ({ maySendStateEvent: () => allowed }) }) }) as unknown as Room;
  expect([mayCall(client, room(true)), mayCall(client, room(true, false))]).toEqual([true, false]);
  Object.assign(spies, { getCrypto: () => undefined });
  expect([mayCall(client, room(true)), mayCall(client, room(false))]).toEqual([false, true]);
});

describe("hosting a call", () => {
  // The frame's side of the widget API, played by hand.
  async function open() {
    const f = fake();
    const iframe = document.body.appendChild(document.createElement("iframe"));
    const posted: { action: string; data: Record<string, unknown>; response?: unknown; requestId: string; api: string; widgetId: string }[] = [];
    const page = iframe.contentWindow!;
    vi.spyOn(page, "postMessage").mockImplementation(((m: never) => void posted.push(m)) as never);
    const onJoined = vi.fn();
    const onClosed = vi.fn();
    const host = hostCall({ client: f.client, room: f.room, iframe, kind: "video", ongoing: true, scheme: "dark", onJoined, onClosed });
    await vi.waitFor(() => expect(iframe.src).toContain("/element-call/1/"));
    const widgetId = new URLSearchParams(iframe.src.split("#?")[1]).get("widgetId")!;
    const say = (data: object) => window.dispatchEvent(new MessageEvent("message", { data, origin: location.origin, source: page }));
    let n = 0;
    const ask = (action: string, data = {}) => say({ api: "fromWidget", widgetId, requestId: `q${++n}`, action, data });
    return { ...f, iframe, posted, host, say, ask, onJoined, onClosed };
  }

  it("hangs up before leaving, and says when the call closes", async () => {
    const c = await open();
    c.ask("io.element.join");
    await vi.waitFor(() => expect(c.onJoined).toHaveBeenCalled());
    c.ask("io.element.close");
    await vi.waitFor(() => expect(c.onClosed).toHaveBeenCalledOnce());
    c.host.stop();
    expect(c.iframe.src).toBe("about:blank");
    expect(c.spies.listenerCount("event") + c.spies.listenerCount("RoomState.events") + c.spies.listenerCount("receivedToDeviceMessage")).toBe(0);
  });

  // Up to the point where it may be told things.
  async function ready() {
    const c = await open();
    const reply = (action: string, response: object) => {
      const m = c.posted.find((p) => p.action === action && p.api === "toWidget" && !p.response);
      if (!m) throw new Error(`no ${action}`);
      c.say({ ...m, response });
    };
    c.ask("content_loaded");
    await vi.waitFor(() => reply("capabilities", { capabilities: [...callCapabilities(ROOM, "@me:hs", "DEV")] }));
    await vi.waitFor(() => expect(c.posted.some((p) => p.action === "theme_change")).toBe(true));
    c.posted.length = 0;
    return { ...c, reply, told: (action: string) => c.posted.filter((p) => p.action === action && p.api === "toWidget").map((p) => p.data) };
  }

  it("hangs up once however often it's asked, also before signing out", async () => {
    const c = await ready();
    c.ask("io.element.join");
    await vi.waitFor(() => expect(c.onJoined).toHaveBeenCalled());
    let left = 0;
    const all = [c.host.leave(), c.host.leave(), leaveCalls(c.client)].map((p) => p.then(() => left++));
    await new Promise((r) => setTimeout(r, 20));
    expect([left, c.told("im.vector.hangup").length]).toEqual([0, 1]);
    c.ask("im.vector.hangup");
    await Promise.all(all);
    expect(isDoneCalling(c.client)).toBe(true);
    c.host.stop();
  });

  it("is told its own room's keys, and only encrypted ones", async () => {
    const c = await ready();
    const key = (room_id: string, encryptionInfo: object | null) => c.spies.emit("receivedToDeviceMessage", { message: { type: KEYS, sender: "@ana:hs", content: { room_id } }, encryptionInfo });
    key("!other:hs", {});
    key(ROOM, null);
    key(ROOM, {});
    await vi.waitFor(() => expect(c.told("send_to_device")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(c.told("send_to_device")).toMatchObject([{ content: { room_id: ROOM }, encrypted: true }]);
    c.host.stop();
  });

  it("is told how things are now, not how they were", async () => {
    const c = await ready();
    const event = (id: string) => new MatrixEvent({ type: MEMBER, room_id: ROOM, sender: "@ana:hs", state_key: "x", event_id: id, content: {} });
    c.spies.emit("RoomState.events", event("$old"), {});
    c.spies.emit("RoomState.events", event("$new"), c.room.getLiveTimeline().getState("f" as never));
    await vi.waitFor(() => c.reply("supported_api_versions", { supported_versions: ["org.matrix.msc2762_update_state"] }));
    const seen = () => JSON.stringify(c.posted);
    await vi.waitFor(() => expect(seen()).toContain("$new"));
    expect(seen()).not.toContain("$old");
    c.host.stop();
  });

  it("is told of an event whose key comes late", async () => {
    const c = await ready();
    let failed = true;
    const event = {
      getRoomId: () => ROOM,
      isState: () => false,
      isEncrypted: () => true,
      isDecryptionFailure: () => failed,
      getClearContent: () => ({ msgtype: "m.bad.encrypted" }),
      getEffectiveEvent: () => ({ type: failed ? "m.room.message" : "m.rtc.member", room_id: ROOM, event_id: "$l", sender: "@ana:hs", content: {} }),
    };
    c.spies.emit("event", event);
    c.spies.emit("Event.decrypted", event);
    failed = false;
    c.spies.emit("Event.decrypted", event);
    c.spies.emit("Event.decrypted", event);
    await vi.waitFor(() => expect(c.told("send_event")).toMatchObject([{ type: "m.rtc.member" }]));
    c.host.stop();
  });

  it("passes on nothing said in the room", async () => {
    const c = await ready();
    const message = new MatrixEvent({ type: "m.room.message", room_id: ROOM, sender: "@ana:hs", event_id: "$m", content: { body: "secret" } });
    c.spies.emit("event", message);
    await new Promise((r) => setTimeout(r, 20));
    expect(c.posted).toEqual([]);
    c.host.stop();
  });
});
