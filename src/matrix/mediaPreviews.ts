// Whether media may show by itself: the account's own setting (Matrix 1.20,
// m.media_preview_config), shared with your other apps, and your choice for
// a single message, which comes before it and is kept on this device.
import { useSyncExternalStore } from "react";
import { ClientEvent, EventType, RoomEvent, RoomStateEvent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { accountDataOnServer } from "./accountData";

const TYPE = "m.media_preview_config";
/** What Element saves it as, from before it was in the spec. */
const EARLIER_TYPE = "io.element.msc4278.media_preview_config";
/** In TYPE's content: what Aether last saved under both names (see merged). */
const SAVED_AS_BOTH = "io.github.fantashley.aether.saved_as_both";

export type MediaPreviews = "on" | "private" | "off";
export interface MediaPreviewConfig {
  media_previews: MediaPreviews;
  invite_avatars: "on" | "off";
}
type Raw = Record<string, unknown> | undefined;

/** What the first of these that has the property says, which may be anything; "on" if none has it. */
const firstWith = (key: keyof MediaPreviewConfig, places: Raw[]) => {
  const found = places.find((p) => p?.[key] !== undefined);
  return found ? found[key] : "on";
};

/** Each property from the first place that has it, or "on"; one that isn't known counts as "off". */
export function resolveConfig(places: Raw[]): MediaPreviewConfig {
  const previews = firstWith("media_previews", places);
  const avatars = firstWith("invite_avatars", places);
  return { media_previews: previews === "on" || previews === "private" ? previews : "off", invite_avatars: avatars === "on" ? "on" : "off" };
}

const contentOf = (from: Pick<Room, "getAccountData"> | MatrixClient, type: string): Raw =>
  (from as { getAccountData(t: string): MatrixEvent | undefined }).getAccountData(type)?.getContent();

const KEYS = ["media_previews", "invite_avatars"] as const;

/** How little it lets show: more for less. */
const strictness = (value: unknown) => (value === "on" ? 0 : value === "private" ? 1 : 2);

/**
 * One setting from the two names. The spec's comes first, except where only
 * the earlier one has changed since Aether saved both alike: an app which
 * knows only that name asked for something else. Which is newer can't be told
 * for sure, so that counts only if it's stricter.
 */
export function merged(now: Raw, earlier: Raw): Raw {
  if (!now || !earlier) return now ?? earlier;
  const both = now[SAVED_AS_BOTH] as Raw | null;
  const out: Record<string, unknown> = { ...earlier, ...now };
  if (both && typeof both === "object")
    for (const key of KEYS) if (now[key] === both[key] && earlier[key] !== undefined && strictness(earlier[key]) > strictness(now[key])) out[key] = earlier[key];
  return out;
}
const settingIn = (from: Room | MatrixClient) => merged(contentOf(from, TYPE), contentOf(from, EARLIER_TYPE));

type Patch = Partial<MediaPreviewConfig>;
/** Changes made here, which count at once, until sync has brought the last of them. */
interface Pending {
  saved: Patch;
  /** Still to be saved, one after another. */
  queue: Patch[];
  tail: Promise<unknown>;
  /** What was saved last, and what the server had before each save, as printed: sync may still bring those. */
  last: string | null;
  older: Set<string>;
  /** Sync brought one while saving. */
  brought: boolean;
}
const pending = new WeakMap<MatrixClient, Pending>();
const print = (content: Raw) => JSON.stringify(KEYS.map((key) => content?.[key] ?? null));

function inAccount(client: MatrixClient): Raw[] {
  const p = pending.get(client);
  return [p && Object.assign({}, p.saved, ...p.queue), settingIn(client)];
}

/** Your setting for every room. */
export function accountConfig(client: MatrixClient): MediaPreviewConfig {
  return resolveConfig(inAccount(client));
}

const PRIVATE_RULES = new Set(["invite", "knock", "restricted", "knock_restricted"]);

/** Whether media in this room may show without being asked for. */
export function mediaShows(client: MatrixClient, room: Room): boolean {
  const { media_previews } = resolveConfig([settingIn(room), ...inAccount(client)]);
  if (media_previews !== "private") return media_previews === "on";
  // Not room.getJoinRule(), which takes a room without a rule for a private one.
  return PRIVATE_RULES.has(room.currentState.getStateEvents(EventType.RoomJoinRules, "")?.getContent().join_rule);
}

// ---------------------------------------------------------------------------
// Your choice for one message.

const CHOICES_KEY = "aether.mediaChoices";
const MAX_CHOICES = 1000;
type Choices = Map<string, boolean>;
/** As last read; null to read again. */
let choices: Choices | null = null;
/** Those that couldn't be stored: storage is full or off. Kept until the app closes. */
const unstored: Choices = new Map();
/** Yours alone: others may sign in here, and see the same message. */
const choiceKey = (client: MatrixClient, eventId: string) => `${client.getUserId()} ${eventId}`;

function readChoices(): Choices {
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(CHOICES_KEY) ?? "[]");
  } catch {
    // Off, or damaged: none.
  }
  const valid = Array.isArray(stored) ? stored.filter((e): e is [string, boolean] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "boolean") : [];
  return new Map([...valid, ...unstored]);
}

/** Show or hide one message's media from now on, whatever the setting. Past MAX_CHOICES, the oldest are forgotten. */
export function chooseMedia(client: MatrixClient, eventId: string, shown: boolean): void {
  const key = choiceKey(client, eventId);
  unstored.delete(key); // To the end, as the newest.
  unstored.set(key, shown);
  const all = readChoices();
  all.delete(key);
  all.set(key, shown);
  choices = new Map([...all].slice(-MAX_CHOICES));
  try {
    localStorage.setItem(CHOICES_KEY, JSON.stringify([...choices]));
    unstored.clear();
  } catch {
    // Kept in unstored.
  }
  tell();
}

/** Another tab chose. (A null key: storage was cleared.) */
const onStorage = (e: StorageEvent) => {
  if (e.key !== CHOICES_KEY && e.key !== null) return;
  choices = null;
  tell();
};

// ---------------------------------------------------------------------------
// For components. One set of listeners per client, however many ask.

const listeners = new Set<() => void>();
const watched = new WeakMap<MatrixClient, { count: number; stop(): void }>();

function subscribe(client: MatrixClient, l: () => void): () => void {
  if (!listeners.size) {
    choices = null; // Other tabs weren't followed meanwhile.
    window.addEventListener("storage", onStorage);
  }
  listeners.add(l);
  let watch = watched.get(client);
  if (!watch) watched.set(client, (watch = { count: 0, stop: follow(client) }));
  watch.count++;
  return () => {
    listeners.delete(l);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
    if (--watch.count) return;
    watched.delete(client);
    watch.stop();
  };
}
const tell = () => {
  for (const l of [...listeners]) l();
};
const isSetting = (event: MatrixEvent) => event.getType() === TYPE || event.getType() === EARLIER_TYPE;

function follow(client: MatrixClient): () => void {
  const onAccount = (event: MatrixEvent) => {
    if (!isSetting(event)) return;
    const p = pending.get(client);
    if (p && event.getType() === TYPE) {
      const brought = print(event.getContent());
      if (p.queue.length) p.brought = true;
      // The last one saved here, or one that someone made since.
      else if (brought === p.last || !p.older.has(brought)) pending.delete(client);
      // From before the last, late; or someone changed it back.
      else void askWhich(client, p);
    }
    tell();
  };
  const onRoom = (event: MatrixEvent) => {
    if (isSetting(event)) tell();
  };
  const onState = (event: MatrixEvent) => {
    if (event.getType() === EventType.RoomJoinRules) tell();
  };
  client.on(ClientEvent.AccountData, onAccount);
  client.on(RoomEvent.AccountData, onRoom);
  client.on(RoomStateEvent.Events, onState);
  return () => {
    client.off(ClientEvent.AccountData, onAccount);
    client.off(RoomEvent.AccountData, onRoom);
    client.off(RoomStateEvent.Events, onState);
  };
}

function useLatest<T extends string | boolean>(client: MatrixClient, read: () => T): T {
  // The same function for a client, so a re-render doesn't subscribe again.
  let sub = subs.get(client);
  if (!sub) subs.set(client, (sub = (l) => subscribe(client, l)));
  return useSyncExternalStore(sub, read);
}
const subs = new WeakMap<MatrixClient, (l: () => void) => () => void>();

const showsFor = (client: MatrixClient, room: Room, eventId: string | undefined) =>
  (choices ??= readChoices()).get(choiceKey(client, eventId ?? "")) ?? mediaShows(client, room);

/** Whether this message's media may show without being asked for: as chosen for it, else by the setting. */
export function useMediaShows(client: MatrixClient, room: Room, eventId: string | undefined): boolean {
  return useLatest(client, () => showsFor(client, room, eventId));
}

/** Those of `events` whose media may show, as useMediaShows. */
export function useThoseShown(client: MatrixClient, room: Room, events: MatrixEvent[]): MatrixEvent[] {
  // As text, which is the same while the answer is.
  const shown = useLatest(client, () => events.map((e) => (showsFor(client, room, e.getId()) ? "1" : "0")).join(""));
  return events.filter((_, i) => shown[i] === "1");
}

/** Whether rooms you're invited to may show their picture. */
export function useInviteAvatars(client: MatrixClient): boolean {
  return useLatest(client, () => accountConfig(client).invite_avatars === "on");
}

export function useMediaPreviewConfig(client: MatrixClient): MediaPreviewConfig {
  const previews = useLatest(client, () => accountConfig(client).media_previews);
  return { media_previews: previews, invite_avatars: useInviteAvatars(client) ? "on" : "off" };
}

/**
 * Change your setting for every room, under both names, so Element follows
 * it too. It counts here at once, and no longer if it can't be saved.
 */
export async function saveMediaPreviewConfig(client: MatrixClient, patch: Patch): Promise<void> {
  const p: Pending = pending.get(client) ?? { saved: {}, queue: [], tail: Promise.resolve(), last: null, older: new Set(), brought: false };
  pending.set(client, p);
  p.queue.push(patch);
  tell();
  const saving = p.tail.then(() => write(client, p, patch));
  p.tail = saving.catch(() => {});
  try {
    await saving;
    Object.assign(p.saved, patch);
  } finally {
    p.queue.splice(p.queue.indexOf(patch), 1);
    // Nothing to wait for: none was saved, or sync brought it before the server's answer.
    if (!p.queue.length) {
      if (p.last === null || print(contentOf(client, TYPE)) === p.last) pending.delete(client);
      else if (p.brought) void askWhich(client, p);
      p.brought = false;
    }
    tell();
  }
}

const ASK_AGAIN_MS = 5_000;

/** Sync's word may be older than the last save, or newer: the server knows. If it's no longer what was saved here, that no longer counts. */
async function askWhich(client: MatrixClient, p: Pending): Promise<void> {
  const last = p.last;
  const over = () => pending.get(client) !== p || p.queue.length > 0 || p.last !== last;
  for (;;) {
    try {
      const now = print(await accountDataOnServer(client, TYPE));
      if (over() || now === last) return;
      pending.delete(client);
      return tell();
    } catch {
      await new Promise((r) => setTimeout(r, ASK_AGAIN_MS));
      if (over() || !watched.has(client)) return;
    }
  }
}

async function write(client: MatrixClient, p: Pending, patch: Patch): Promise<void> {
  const [now, earlier] = await Promise.all([accountDataOnServer(client, TYPE), accountDataOnServer(client, EARLIER_TYPE)]);
  p.older.add(print(now));
  // Some clients pick one whole event. Carry over missing settings so
  // creating it can't hide a stricter choice under the other name. Keep
  // conflicting choices and app-specific fields in their own records.
  const next: Record<string, unknown> = { ...now, ...patch };
  const legacy: Record<string, unknown> = { ...earlier, ...patch };
  const previous = now[SAVED_AS_BOTH];
  const both: Record<string, unknown> = previous && typeof previous === "object" ? { ...previous } : {};
  for (const key of KEYS) {
    if (next[key] === undefined && legacy[key] === undefined) continue;
    if (next[key] === undefined) next[key] = legacy[key];
    if (legacy[key] === undefined) legacy[key] = next[key];
    if (next[key] === legacy[key]) both[key] = next[key];
  }
  await client.setAccountDataRaw(EARLIER_TYPE as never, legacy as never);
  await client.setAccountDataRaw(TYPE as never, { ...next, [SAVED_AS_BOTH]: both } as never);
  p.last = print(next);
}
