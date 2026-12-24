// Running a call inside Aether. The call itself is Element Call, a separate
// app in a frame, which asks Aether for everything it needs from Matrix
// through the widget API. It's given what a call takes, in the call's room, and
// nothing else: no messages, to read or to send. That guards against mistakes,
// not malice: it's served from Aether's own address, where a page could reach
// Aether's storage, so it's code to trust as much as Aether's own.
import {
  AutoDiscovery,
  ClientEvent,
  EventTimeline,
  EventType,
  KnownMembership,
  MatrixError,
  MatrixEventEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type ReceivedToDeviceMessage,
  type Room,
  type RoomState,
  type StateEvents,
  type TimelineEvents,
} from "matrix-js-sdk";
import {
  ClientWidgetApi,
  EventDirection,
  MatrixCapabilities,
  OpenIDRequestState,
  Widget,
  WidgetDriver,
  WidgetEventCapability,
  type Capability,
  type IOpenIDUpdate,
  type IRoomEvent,
  type IWidgetApiRequest,
  type SimpleObservable,
} from "matrix-widget-api";
import { NARROW } from "../components/useSwipeBack";
import { encryptionUnavailable } from "./crypto";
import { directRoomIds } from "./hooks";
import { imageBlob } from "./media";

declare const __ELEMENT_CALL_PATH__: string;

const MEMBER = EventType.GroupCallMemberPrefix;
const KEYS = EventType.CallEncryptionKeysPrefix;
/** Says which of a room's members are bots, so a call doesn't ring them. */
const FUNCTIONAL = "io.element.functional_members";
const REACTION = "io.element.call.reaction";

/** How long hanging up may take before the call is closed regardless. */
const HANG_UP_MS = 5000;
/** How long before a server found to have no calls is asked again. */
const ASK_AGAIN_MS = 10 * 60 * 1000;

/** How long to wait before trying again to leave a call, each time it fails; from then on, as long as the last. */
const TRY_AGAIN_MS = [1, 3, 10, 30, 60].map((s) => s * 1000);

const atMost = (ms: number, done: Promise<unknown>) => Promise.race([done, new Promise((r) => setTimeout(r, ms))]);

const isLivekit = (t: unknown) => ["livekit", "m.livekit"].includes((t as { type?: string } | null)?.type ?? "");

/** Whether this means the server no longer has something waiting to be sent: it was called off, or sent already. */
const isGone = (e: unknown) => e instanceof MatrixError && (e.httpStatus === 404 || e.httpStatus === 409);

/**
 * Whether your homeserver names a server to carry calls' sound and video.
 * Element Call won't join a call without one, whoever started it. Throws if
 * it can't tell.
 */
export async function hasCallServer(client: MatrixClient): Promise<boolean> {
  try {
    if ((await client.getRTCTransports()).some(isLivekit)) return true;
  } catch (e) {
    // A server that doesn't know the question may still answer the older way, below.
    if (!(e instanceof MatrixError) || (e.httpStatus !== 404 && e.errcode !== "M_UNRECOGNIZED")) throw e;
  }
  const config = (await AutoDiscovery.getRawClientConfig(client.getDomain() ?? undefined)) as Record<string, unknown>;
  const foci = config["org.matrix.msc4143.rtc_foci"];
  return Array.isArray(foci) && foci.some(isLivekit);
}

const answers = new WeakMap<MatrixClient, { at: number; answer: Promise<boolean | null> }>();

/** `hasCallServer`, or null if it couldn't be told. A no is asked again after a while. */
export function callServerKnown(client: MatrixClient): Promise<boolean | null> {
  const last = answers.get(client);
  if (last && Date.now() - last.at < ASK_AGAIN_MS) return last.answer;
  const answer: Promise<boolean | null> = hasCallServer(client).then(
    (yes) => {
      if (yes) answers.set(client, { at: Infinity, answer });
      return yes;
    },
    () => {
      answers.delete(client);
      return null;
    },
  );
  answers.set(client, { at: Date.now(), answer });
  return answer;
}

/** Whether you can be in a call in this room: it lets you, and if it's encrypted, so can this device. */
export function mayCall(client: MatrixClient, room: Room): boolean {
  const me = client.getUserId();
  if (isDoneCalling(client)) return false;
  if (room.hasEncryptionStateEvent() && (!client.getCrypto() || encryptionUnavailable(client))) return false;
  return !!me && !!client.getDeviceId() && !!room.getLiveTimeline().getState(EventTimeline.FORWARDS)?.maySendStateEvent(MEMBER, me);
}

export type CallKind = "voice" | "video";

/**
 * The address Element Call opens at, which tells it who and where you are
 * (after the #, so it's never sent to a server) and what you're doing.
 */
export function callUrl(client: MatrixClient, room: Room, opts: { widgetId: string; kind: CallKind; ongoing: boolean; scheme: string }): string {
  const direct = directRoomIds(client).has(room.roomId);
  const intent = [opts.ongoing ? "join_existing" : "start_call", direct && "dm", opts.kind === "voice" && "voice"].filter(Boolean).join("_");
  const params = new URLSearchParams({
    widgetId: opts.widgetId,
    parentUrl: window.location.href.split("#")[0],
    roomId: room.roomId,
    userId: client.getUserId()!,
    deviceId: client.getDeviceId()!,
    baseUrl: client.baseUrl,
    intent,
    // Calling someone rings them at once. Any other call first shows your
    // camera and microphone, off or on as you choose.
    skipLobby: String(direct && !opts.ongoing),
    returnToLobby: "false",
    // On a phone it expects an app around it that draws the header and picks the speaker.
    header: "none",
    controlledAudioDevices: "false",
    // Phones can't share their screen, and the button would push hanging up off a narrow one.
    hideScreensharing: String(!navigator.mediaDevices?.getDisplayMedia || window.matchMedia(NARROW).matches),
    // Never a stranger's server to find a route by.
    allowIceFallback: "false",
    background: "solid",
    theme: opts.scheme,
    lang: navigator.language,
  });
  return `${window.location.origin}${__ELEMENT_CALL_PATH__}#?${params}`;
}

/** Whether a call's key, as sent between devices, is for this room's call. */
const isFor = (room: Room, content: unknown) => (content as { room_id?: unknown } | null)?.room_id === room.roomId;

const { Send, Receive } = EventDirection;
const both = [Send, Receive];

/** All a call may do. */
export function callCapabilities(roomId: string, userId: string, deviceId: string): Set<Capability> {
  const inRoom = (d: EventDirection, type: string) => WidgetEventCapability.forRoomEvent(d, type).raw;
  const state = (d: EventDirection, type: string, key?: string) => WidgetEventCapability.forStateEvent(d, type, key).raw;
  const device = `${userId}_${deviceId}`;
  return new Set([
    MatrixCapabilities.AlwaysOnScreen,
    MatrixCapabilities.MSC4039DownloadFile,
    MatrixCapabilities.MSC4157SendDelayedEvent,
    MatrixCapabilities.MSC4157UpdateDelayedEvent,
    MatrixCapabilities.MSC4407SendStickyEvent,
    MatrixCapabilities.MSC4407ReceiveStickyEvent,
    MatrixCapabilities.MSC4515RtcTransports,
    MatrixCapabilities.MSC4533RtcLivekitGetToken,
    MatrixCapabilities.MSC4533RtcLivekitDelegateDelayedLeave,
    `org.matrix.msc2762.timeline:${roomId}`,
    // Who's in the room and in the call, and your own place in it.
    ...[EventType.RoomCreate, EventType.RoomName, EventType.RoomMember, EventType.RoomEncryption, EventType.RTCSlot, FUNCTIONAL, MEMBER].map((t) => state(Receive, t)),
    ...[userId, `_${device}`, `_${device}_m.call`, device, `${device}_m.call`].map((key) => state(Send, MEMBER, key)),
    // Ringing people.
    ...[EventType.CallNotify, EventType.RTCNotification].map((t) => inRoom(Send, t)),
    // Being in the call the newer way, declining, reactions and raised hands (taken down by deleting them).
    inRoom(Receive, EventType.RTCMembership), // What that was called before.
    ...both.flatMap((d) => [EventType.RTCDecline, EventType.RTCMembershipStable, EventType.Reaction, EventType.RoomRedaction, REACTION].map((t) => inRoom(d, t))),
    // The call's keys go between devices only, where they're always encrypted: never into the room, which may not be.
    ...both.flatMap((d) => [KEYS, EventType.RTCEncryptionKey].map((t) => WidgetEventCapability.forToDeviceEvent(d, t).raw)),
  ]);
}

const statePlace = (roomId: string, stateKey: string) => JSON.stringify([roomId, stateKey]);

const raw = (event: MatrixEvent) => event.getEffectiveEvent() as unknown as IRoomEvent;

/** A place taken in a call, and how to give it up. */
interface Place {
  owner: CallDriver;
  leave(): Promise<unknown>;
}

/**
 * Your places in calls: what tells everyone else you're in one. Everything
 * that changes them, now or later, goes through here one after another, so
 * what's left of one call is cleared up before you're in the next.
 */
class Places {
  private readonly held = new Map<string, Place>();
  /** Calls not yet cleared up after, or not over. */
  private readonly calls = new Set<CallDriver>();
  private last: Promise<unknown> = Promise.resolve();

  add(call: CallDriver) {
    this.calls.add(call);
  }

  next<T>(change: () => Promise<T>): Promise<T> {
    const done = this.last.then(change);
    this.last = done.catch(() => {});
    return done;
  }

  take<T>(id: string, place: Place, send: () => Promise<T>): Promise<T> {
    return this.next(async () => {
      place.owner.notOver();
      // What an earlier call left with the server would take you out of this
      // one. If it can't be called off, you can't join yet.
      for (const call of this.calls) if (call.over && call.roomId === place.owner.roomId) await call.cancelDelayed();
      // Noted before it's sent: it may arrive even if the answer doesn't.
      this.held.set(id, place);
      return send();
    });
  }

  leave<T>(id: string, owner: CallDriver, send: () => Promise<T>): Promise<T> {
    return this.next(async () => {
      const answer = await send();
      if (this.held.get(id)?.owner === owner) this.held.delete(id);
      return answer;
    });
  }

  /** Clear up after a call that's over; rejects if some of it is still to do. A place you've since taken again isn't its any more. */
  clearUp(call: CallDriver): Promise<void> {
    return this.next(async () => {
      for (const [id, place] of [...this.held]) {
        if (place.owner !== call) continue;
        await place.leave().catch((e) => {
          if (call.inRoom()) throw e; // Out of the room is out of its call.
        });
        this.held.delete(id);
      }
      // Last: until you're out, what the server has waiting is the other way out.
      await call.cancelDelayed();
      this.calls.delete(call);
    });
  }

  settled = () => this.last;
}

const places = new WeakMap<MatrixClient, Places>();
function placesOf(client: MatrixClient): Places {
  let of = places.get(client);
  if (!of) places.set(client, (of = new Places()));
  return of;
}

/** What Element Call asks for, done with your account, for one room. */
export class CallDriver extends WidgetDriver {
  /** The call is over: it can only be left now, not joined. */
  over = false;
  private readonly places: Places;
  private tidied: Promise<void> | null = null;
  readonly roomId: string;
  /** What the call sent, which is all it may delete. */
  private readonly sent = new Set<string>();
  /** What the call has the server waiting to send, each to give up a place in the call. */
  private readonly delayed = new Map<string, string>();

  constructor(
    private readonly client: MatrixClient,
    private readonly room: Room,
  ) {
    super();
    this.roomId = room.roomId;
    this.places = placesOf(client);
    this.places.add(this);
  }

  /**
   * The call is over: give up your place in it, if the call itself didn't.
   * Done after the first try, whatever came of it; if it failed, it's tried
   * again, or people would see you in a call long after you left it.
   */
  tidy(): Promise<void> {
    this.over = true;
    return (this.tidied ??= this.tryToTidy(0));
  }

  private async tryToTidy(tries: number): Promise<void> {
    try {
      await this.places.clearUp(this);
    } catch {
      setTimeout(
        () => {
          if (this.client.clientRunning) void this.tryToTidy(tries + 1);
        },
        TRY_AGAIN_MS[Math.min(tries, TRY_AGAIN_MS.length - 1)],
      );
    }
  }

  /** Call off what the server has waiting to be sent; rejects if it can't be. Only for `Places`, in its turn. */
  async cancelDelayed(): Promise<void> {
    for (const id of [...this.delayed.keys()]) {
      await this.scheduled(id, () => this.client._unstable_cancelScheduledDelayedEvent(id)).catch((e) => {
        if (!isGone(e)) throw e;
      });
      this.delayed.delete(id);
    }
  }

  /** Do something about what the server has waiting, forgetting it if it's gone. */
  private scheduled<T>(id: string, act: () => Promise<T>): Promise<T> {
    return act().catch((e) => {
      if (isGone(e)) this.delayed.delete(id);
      throw e;
    });
  }

  inRoom() {
    return this.room.getMyMembership() === KnownMembership.Join;
  }

  notOver() {
    if (this.over || isDoneCalling(this.client)) throw new Error("This call is over.");
  }

  /** Send what puts you in the call or takes you out of it. */
  private place<T>(id: string, leaving: boolean, leave: () => Promise<unknown>, send: () => Promise<T>): Promise<T> {
    return leaving ? this.places.leave(id, this, send) : this.places.take(id, { owner: this, leave }, send);
  }

  /**
   * The place in the call that a sticky event of this device takes or gives
   * up. All your devices send such events as you, told apart only by a key,
   * so it must not be one that another device is using.
   */
  private stickyPlace(type: string, content: unknown) {
    const { slot_id, member, msc4354_sticky_key: key } = content as { slot_id?: unknown; member?: Record<string, unknown>; msc4354_sticky_key?: unknown };
    if (type !== EventType.RTCMembershipStable || typeof key !== "string" || member?.id !== key) throw new Error("A call can only send its own place in it this way.");
    const me = this.client.getUserId()!;
    const mine = this.client.getDeviceId();
    const leaving = member.membership === "leave";
    if (!leaving && (member.user_id !== me || member.device_id !== mine)) throw new Error("A call can only join as this device.");
    const now = this.room._unstable_getKeyedStickyEvent(me, type, key)?.getContent<{ member?: { device_id?: unknown } }>().member?.device_id;
    if (now !== undefined && now !== mine) throw new Error("That place is another device's.");
    return { id: JSON.stringify([this.roomId, type, key]), leaving, left: { slot_id, member: { id: key, membership: "leave" }, msc4354_sticky_key: key } };
  }

  /** Have the server give up a place later, should this device vanish. */
  private later(place: string, send: () => Promise<{ delay_id: string }>) {
    return this.places.next(async () => {
      this.notOver();
      const { delay_id } = await send();
      this.delayed.set(delay_id, place);
      return { roomId: this.roomId, delayId: delay_id };
    });
  }

  private own(delayId: string) {
    if (!this.delayed.has(delayId)) throw new Error("A call can only change what it set to be sent.");
  }

  private check(roomId?: string | null) {
    if (roomId && roomId !== this.room.roomId) throw new Error("A call can only use its own room.");
    return this.room.roomId;
  }

  async validateCapabilities(requested: Set<Capability>): Promise<Set<Capability>> {
    const allowed = callCapabilities(this.room.roomId, this.client.getUserId()!, this.client.getDeviceId()!);
    return new Set([...requested].filter((c) => allowed.has(c)));
  }

  async sendEvent(type: string, content: unknown, stateKey: string | null = null, target?: string | null) {
    const roomId = this.check(target);
    if (stateKey !== null) {
      const put = (body: unknown) => this.client.sendStateEvent(roomId, type as keyof StateEvents, body as StateEvents[keyof StateEvents], stateKey);
      const leaving = !Object.keys(content as object).length;
      const { event_id } = await this.place(statePlace(roomId, stateKey), leaving, () => put({}), () => put(content));
      return { roomId, eventId: event_id };
    }
    if (type === EventType.RTCMembershipStable) throw new Error("A place in the call lasts only so long.");
    if (type === EventType.RoomRedaction) {
      const id = (content as { redacts?: unknown }).redacts;
      if (typeof id !== "string" || !this.sent.has(id)) throw new Error("A call can only delete what it sent.");
      return { roomId, eventId: (await this.client.redactEvent(roomId, id)).event_id };
    }
    const { event_id } = await this.client.sendEvent(roomId, type as keyof TimelineEvents, content as TimelineEvents[keyof TimelineEvents]);
    this.sent.add(event_id);
    return { roomId, eventId: event_id };
  }

  async sendStickyEvent(stickyMs: number, type: string, content: unknown, target?: string | null) {
    const roomId = this.check(target);
    const put = (body: unknown) => this.client._unstable_sendStickyEvent(roomId, stickyMs, null, type as keyof TimelineEvents, body as TimelineEvents[keyof TimelineEvents]);
    // Ringing, or declining to answer: no place in the call.
    if (type === EventType.RTCNotification || type === EventType.RTCDecline) {
      const { event_id } = await put(content);
      this.sent.add(event_id);
      return { roomId, eventId: event_id };
    }
    const { id, leaving, left } = this.stickyPlace(type, content);
    const { event_id } = await this.place(id, leaving, () => put(left), () => put(content));
    return { roomId, eventId: event_id };
  }

  async sendDelayedEvent(delay: number, type: string, content: unknown, stateKey: string | null = null, target?: string | null) {
    const roomId = this.check(target);
    if (stateKey === null || type !== MEMBER || Object.keys(content as object).length) throw new Error("A call can only be left later.");
    return this.later(statePlace(roomId, stateKey), () => this.client._unstable_sendDelayedStateEvent(roomId, delay, MEMBER, {}, stateKey));
  }

  async sendDelayedStickyEvent(delay: number, stickyMs: number, type: string, content: unknown, target?: string | null) {
    const roomId = this.check(target);
    const { id, leaving } = this.stickyPlace(type, content);
    if (!leaving) throw new Error("A call can only be left later.");
    return this.later(id, () => this.client._unstable_sendStickyDelayedEvent(roomId, stickyMs, delay, null, type as keyof TimelineEvents, content as TimelineEvents[keyof TimelineEvents]));
  }

  async cancelScheduledDelayedEvent(id: string) {
    this.own(id);
    await this.scheduled(id, () => this.client._unstable_cancelScheduledDelayedEvent(id));
    this.delayed.delete(id);
  }

  async restartScheduledDelayedEvent(id: string) {
    this.own(id);
    await this.scheduled(id, () => this.client._unstable_restartScheduledDelayedEvent(id));
  }

  async sendScheduledDelayedEvent(id: string) {
    this.own(id);
    await this.places.leave(this.delayed.get(id)!, this, () => this.scheduled(id, () => this.client._unstable_sendScheduledDelayedEvent(id)));
    this.delayed.delete(id);
  }

  /** The call's keys, to the devices in it: only ever encrypted. */
  async sendToDevice(type: string, encrypted: boolean, contentMap: Record<string, Record<string, object>>) {
    const crypto = this.client.getCrypto();
    if (!encrypted || !crypto) throw new Error("A call's keys can't be sent unencrypted.");
    if (!Object.values(contentMap).every((devices) => Object.values(devices).every((content) => isFor(this.room, content)))) {
      throw new Error("A call can only send its own room's keys.");
    }
    // The same content goes to its devices in one go.
    const batches = new Map<string, { userId: string; deviceId: string }[]>();
    for (const [userId, devices] of Object.entries(contentMap)) {
      for (const [deviceId, content] of Object.entries(devices)) {
        const text = JSON.stringify(content);
        const ids = deviceId === "*" ? [...((await crypto.getUserDeviceInfo([userId], true)).get(userId)?.keys() ?? [])] : [deviceId];
        batches.set(text, [...(batches.get(text) ?? []), ...ids.map((id) => ({ userId, deviceId: id }))]);
      }
    }
    await Promise.all([...batches].filter(([, to]) => to.length).map(async ([text, to]) => this.client.queueToDevice(await crypto.encryptToDeviceMessages(type, to, JSON.parse(text)))));
  }

  async readRoomTimeline(roomId: string, type: string, _msgtype: string | undefined, stateKey: string | undefined, limit: number, since: string | undefined) {
    this.check(roomId);
    const found: IRoomEvent[] = [];
    for (const event of [...this.room.getLiveTimeline().getEvents()].reverse()) {
      if (event.getId() === since || (limit > 0 && found.length >= limit)) break;
      if (event.getType() === type && (stateKey === undefined || event.getStateKey() === stateKey)) found.push(raw(event));
    }
    return found;
  }

  async readRoomState(roomId: string, type: string, stateKey: string | undefined) {
    this.check(roomId);
    const state = this.room.getLiveTimeline().getState(EventTimeline.FORWARDS);
    if (stateKey === undefined) return (state?.getStateEvents(type) ?? []).map(raw);
    const event = state?.getStateEvents(type, stateKey);
    return event ? [raw(event)] : [];
  }

  async readStickyEvents(roomId: string) {
    this.check(roomId);
    return [...this.room._unstable_getStickyEvents()].map(raw);
  }

  async readEventRelations(eventId: string, roomId?: string, relationType?: string, eventType?: string, from?: string, to?: string, limit?: number, direction?: "f" | "b") {
    const found = await this.client.relations(this.check(roomId), eventId, relationType ?? null, eventType ?? null, { from, to, limit, dir: direction as never });
    return { chunk: found.events.map(raw), nextBatch: found.nextBatch ?? undefined, prevBatch: found.prevBatch ?? undefined };
  }

  /** Proof of who you are, for the call server. It gives no access to your account. */
  askOpenID(observer: SimpleObservable<IOpenIDUpdate>) {
    this.client.getOpenIdToken().then(
      (token) => observer.update({ state: OpenIDRequestState.Allowed, token }),
      () => observer.update({ state: OpenIDRequestState.Blocked }),
    );
  }

  async getRtcTransports() {
    return { rtc_transports: await this.client.getRTCTransports() };
  }

  async getRtcLivekitToken(data: Parameters<WidgetDriver["getRtcLivekitToken"]>[0]) {
    this.check(data.room_id);
    return { ...(await this.client.getLivekitToken(data)) };
  }

  async delegateRtcLivekitDelayedLeave(data: Parameters<WidgetDriver["delegateRtcLivekitDelayedLeave"]>[0]) {
    this.check(data.room_id);
    this.own(data.delay_id);
    await this.client.delegateDelayedLeave(data);
    return {};
  }

  /** The pictures of the people in the call. */
  async downloadFile(uri: string) {
    return { file: await imageBlob(this.client, uri) };
  }

  getKnownRooms() {
    return [this.room.roomId];
  }

  processError(error: unknown) {
    return error instanceof MatrixError ? { matrix_api_error: error.asWidgetApiErrorData() } : undefined;
  }
}

export interface CallHost {
  /** Hang up if you're in the call, and give up your place in it. */
  leave(): Promise<void>;
  setScheme(scheme: string): void;
  /** Stop answering the frame. */
  stop(): void;
}

const hosts = new WeakMap<MatrixClient, CallHost>();
const closing = new WeakSet<MatrixClient>();

/** Whether this account is done with calls here: it's being signed out, or stopped. */
export const isDoneCalling = (client: MatrixClient) => closing.has(client);

/** Before this account stops being used here: hang up, and give up your place in any call. */
export async function leaveCalls(client: MatrixClient): Promise<void> {
  closing.add(client);
  await hosts.get(client)?.leave();
  await atMost(HANG_UP_MS, placesOf(client).settled());
}

/** Open a call in `iframe`, and answer it until it's stopped. */
export function hostCall(opts: {
  client: MatrixClient;
  room: Room;
  iframe: HTMLIFrameElement;
  kind: CallKind;
  ongoing: boolean;
  scheme: string;
  onJoined(): void;
  /** It's over: hung up, or closed before joining. */
  onClosed(): void;
}): CallHost {
  const { client, room, iframe } = opts;
  const widgetId = `aether-call-${crypto.randomUUID()}`;
  const url = callUrl(client, room, { ...opts, widgetId });
  const driver = new CallDriver(client, room);
  // It says itself when it's loaded: the frame's own load event comes too soon.
  const widget = new Widget({ id: widgetId, creatorUserId: client.getUserId()!, type: "m.call", url, waitForIframeLoad: false });
  const api = new ClientWidgetApi(widget, iframe, driver);
  api.setViewedRoomId(room.roomId);

  let scheme = opts.scheme;
  let ready = false;
  let joined = false;
  let stopped = false;
  let leaving: Promise<void> | null = null;
  let hungUp: () => void = () => {};
  const theme = () => void api.updateTheme({ name: scheme }).catch(() => {});
  api.once("ready", () => {
    ready = true;
    theme();
  });
  const answer = (action: string, then: () => void) =>
    api.on(`action:${action}`, (e: CustomEvent<IWidgetApiRequest>) => {
      e.preventDefault();
      api.transport.reply(e.detail, {});
      then();
    });
  answer("io.element.join", () => {
    joined = true;
    opts.onJoined();
  });
  answer("im.vector.hangup", () => {
    joined = false;
    hungUp();
  });
  answer("io.element.close", () => {
    joined = false;
    hungUp();
    opts.onClosed();
  });
  answer("io.element.device_mute", () => {});
  answer("set_always_on_screen", () => {}); // It always stays.

  // Events in the room as they come; the widget API passes on only what the
  // call may read. One still locked goes once it's decrypted.
  const locked = new WeakSet<MatrixEvent>();
  const feed = (event: MatrixEvent) => void api.feedEvent(raw(event)).catch(() => {});
  const onEvent = (event: MatrixEvent) => {
    if (event.getRoomId() !== room.roomId || event.isState()) return;
    if (event.isEncrypted() && (event.isDecryptionFailure() || !event.getClearContent())) {
      locked.add(event);
      void client.decryptEventIfNeeded(event);
    } else feed(event);
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (event.isDecryptionFailure() || !locked.delete(event)) return;
    feed(event);
  };
  const onState = (event: MatrixEvent, state: RoomState) => {
    // Reading back through the room loads what was so then, which isn't now.
    if (event.getRoomId() === room.roomId && state === room.getLiveTimeline().getState(EventTimeline.FORWARDS)) void api.feedStateUpdate(raw(event)).catch(() => {});
  };
  const onToDevice = ({ message, encryptionInfo }: ReceivedToDeviceMessage) => {
    // A key anyone could have read, or put there, is no key; and another room's is none of this call's business.
    if (encryptionInfo && isFor(room, message.content)) void api.feedToDevice(message, true).catch(() => {});
  };
  client.on(ClientEvent.Event, onEvent);
  client.on(MatrixEventEvent.Decrypted, onDecrypted);
  client.on(RoomStateEvent.Events, onState);
  client.on(ClientEvent.ReceivedToDeviceMessage, onToDevice);

  // Everyone's name first, where they aren't loaded yet; without them the call still works.
  void room
    .loadMembersIfNeeded()
    .catch(() => {})
    .then(() => {
      if (!stopped) iframe.src = url;
    });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    client.off(ClientEvent.Event, onEvent);
    client.off(MatrixEventEvent.Decrypted, onDecrypted);
    client.off(RoomStateEvent.Events, onState);
    client.off(ClientEvent.ReceivedToDeviceMessage, onToDevice);
    api.stop();
    api.removeAllListeners();
    // Lets go of the camera and microphone.
    iframe.src = "about:blank";
    if (hosts.get(client) === host) hosts.delete(client);
    hungUp();
    void driver.tidy();
  };

  const hangUp = async () => {
    if (joined && ready && !stopped) {
      const done = new Promise<void>((r) => (hungUp = r));
      api.transport.send("im.vector.hangup", {}).catch(() => {});
      await atMost(HANG_UP_MS, done);
    }
    // The call closes even if the server doesn't answer; leaving it goes on behind the scenes.
    await atMost(HANG_UP_MS, driver.tidy());
  };

  const host: CallHost = {
    leave: () => (leaving ??= hangUp()),
    setScheme(to) {
      scheme = to;
      if (ready && !stopped) theme();
    },
    stop,
  };
  hosts.set(client, host);
  return host;
}
