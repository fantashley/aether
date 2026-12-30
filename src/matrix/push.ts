import { useSyncExternalStore } from "react";
import type { IPusherRequest, MatrixClient } from "matrix-js-sdk";
import { randomId } from "./storage";
import { deviceName, isIOSApp, pushToken, saveRoomNames, stopPushes } from "../native";

// Notifications while the app on an iPhone or iPad isn't open. The homeserver
// tells a gateway about each message its push rules say to notify about, and
// the gateway has Apple's push service show it. In an encrypted room the
// homeserver can't read who is mentioned, so by default that's every message.

/** Has the key to send to Aether through Apple, whichever homeserver asks. */
const GATEWAY = "https://matrix.fantashley.com/_matrix/push/v1/notify";
/** What the gateway calls builds that use Apple's server for development, and all others. */
const appId = (sandbox: boolean) => (sandbox ? "com.fantashley.aether.ios.dev" : "com.fantashley.aether.ios");

/**
 * The gateway sends this on to Apple, with the room's and event's IDs. Nothing
 * of the message goes with it. `mutable-content` has iOS start the app's
 * extension (NotificationService.swift), which adds the room's name.
 */
const payload = (tag: string) => ({ aps: { alert: { body: "New message" }, sound: "default", "mutable-content": 1 }, tag });

/** How long to wait for Apple, which may answer only once there's a connection, or for the homeserver. */
const WAIT_MS = 20_000;
/** How long signing out waits for pushes to stop. */
const SIGN_OUT_WAIT_MS = 3000;

/** What the homeserver may push to, from before it's asked to until it has said it stopped. */
interface Pusher {
  userId: string | null;
  /** Comes with each push for this account, and says nothing of whose it is. */
  tag: string;
  pushkey: string;
  appId: string;
}

const SAVED = "aether.push";
const saved = (): Pusher | null => {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? "null");
  } catch {
    return null;
  }
};

/** What's wanted: pushes on for a client, or off (telling its homeserver, if there's still a client to do that with). */
interface Goal {
  on: boolean;
  client: MatrixClient | null;
}
let goal: Goal | null = null;
/** The goal last reached. */
let reached: Goal | null = null;
/** Who the homeserver has said, since the app started, that it pushes for. */
let active: MatrixClient | null = null;
let settling: Promise<void> | null = null;
/** How often a request that was given up on turned out to go through late, which may have undone what came after it. */
let upsets = 0;
/** Turning them off on this device, which has to be done before they're turned on again. */
let stopping: Promise<void> = Promise.resolve();

let failed = false;
const watchers = new Set<() => void>();
function setFailed(now: boolean) {
  failed = now;
  for (const tell of watchers) tell();
}

/** Whether pushes couldn't be turned on, when last tried. */
export function usePushFailed(): boolean {
  return useSyncExternalStore(
    (tell) => {
      watchers.add(tell);
      return () => watchers.delete(tell);
    },
    () => failed,
  );
}

/** Whether this account's messages are pushed to this device. */
export const pushing = (client: MatrixClient): boolean => active === client;

/** Whether a push with this tag is for this account, and not one signed out while the server couldn't be told. */
export function isPushFor(client: MatrixClient, tag: string | null | undefined): boolean {
  const pusher = saved();
  return !!pusher && pusher.userId === client.getUserId() && pusher.tag === tag;
}

/** Longer than a notification shows. */
const MAX_NAME = 100;
/** Without what would keep all of them from being saved: half of a character. */
const plain = (name: string) => [...name.replace(/\p{Surrogate}/gu, "\uFFFD").replace(/\s+/g, " ").trim()].slice(0, MAX_NAME).join("");

/** The names last saved here, with their tag, and the saving under way. */
let named = "";
let naming: Promise<void> | null = null;

/**
 * Have pushes for this account say which room they're from. `names` is asked
 * for only while there are pushes, and what it says kept on this device only.
 */
export function namePushes(client: MatrixClient, names: () => Iterable<[roomId: string, name: string]>): Promise<void> {
  if (naming) return naming; // Asked again after the next sync.
  const tag = saved()?.tag;
  if (!pushing(client) || !tag) return Promise.resolve();
  const all = Object.fromEntries([...names()].map(([id, name]) => [id, plain(name)] as const).filter(([, name]) => name));
  const now = JSON.stringify([tag, all]);
  if (now === named) return Promise.resolve();
  named = now;
  naming = saveRoomNames(tag, all)
    .catch((err) => {
      named = "";
      console.warn("Couldn't save the rooms' names for notifications", err);
    })
    // Turned off meanwhile: that may have been done first, and these are to be forgotten too.
    .then(() => (pushing(client) ? undefined : saveRoomNames("", {}).catch(() => {})))
    .finally(() => (naming = null));
  return naming;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Don't wait for ever. What's given up on may still happen, after what's done next: once it's over, make sure of the goal again, after `whenLate`. */
async function bounded<T>(what: Promise<T>, whenLate?: () => void): Promise<T> {
  let late = false;
  let timer: ReturnType<typeof setTimeout>;
  const again = () => {
    if (!late) return;
    whenLate?.();
    upsets++;
    reached = null;
    void settle();
  };
  what.then(again, again);
  const giveUp = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      late = true;
      no(new Error("No answer"));
    }, WAIT_MS);
  });
  return Promise.race([what, giveUp]).finally(() => clearTimeout(timer));
}

async function turnOn(client: MatrixClient, over: () => boolean) {
  await bounded(stopping.catch(() => {}));
  if (over()) return;
  const { token, sandbox } = await bounded(pushToken());
  if (over()) return;
  const userId = client.getUserId();
  const before = saved();
  const mine = before?.userId === userId ? before : null;
  const pusher: Pusher = { userId, tag: mine?.tag ?? randomId(), pushkey: token, appId: appId(sandbox) };
  if (mine && (mine.pushkey !== pusher.pushkey || mine.appId !== pusher.appId)) {
    // Apple no longer takes the old one, so it goes by itself if this fails.
    await bounded(client.removePusher(mine.pushkey, mine.appId)).catch(() => {});
    if (over()) return;
  }
  const save = () => localStorage.setItem(SAVED, JSON.stringify(pusher));
  save();
  await bounded(
    client.setPusher({
      kind: "http",
      app_id: pusher.appId,
      pushkey: pusher.pushkey,
      app_display_name: "Aether",
      device_display_name: deviceName(),
      lang: navigator.language || "en",
      // Not anyone else's who was signed in here.
      append: false,
      data: { url: GATEWAY, format: "event_id_only", default_payload: payload(pusher.tag) } as IPusherRequest["data"],
    }),
    // It may have been turned off since, and this forgotten.
    () => goal?.client?.getUserId() === userId && !saved() && save(),
  );
  if (over()) return;
  active = client;
  setFailed(false);
}

async function turnOff(client: MatrixClient | null) {
  // Apple then refuses pushes, and the gateway has the homeserver give up,
  // even if it can't be told here.
  await bounded(stopping.catch(() => (stopping = stopPushes())));
  const pusher = saved();
  const before = upsets;
  if (client && pusher && pusher.userId === client.getUserId()) await bounded(client.removePusher(pusher.pushkey, pusher.appId));
  // An earlier request may have put it back since: it's then removed again.
  if (upsets === before) localStorage.removeItem(SAVED);
}

/** Work towards the goal, one step at a time, until it's reached or fails. It's tried again when next asked for. */
function settle(): Promise<void> {
  if (settling) return settling;
  if (!goal || goal === reached) return Promise.resolve();
  settling = work();
  return settling;
}

async function work() {
  try {
    while (goal && goal !== reached) {
      const now: Goal = goal;
      const before = upsets;
      try {
        if (now.on) await turnOn(now.client!, () => goal !== now);
        else await turnOff(now.client);
        if (goal === now && upsets === before) reached = now;
      } catch (err) {
        if (goal !== now) continue;
        console.warn(`Couldn't turn push notifications ${now.on ? "on" : "off"}`, err);
        if (now.on) {
          active = null; // The page notifies by itself meanwhile.
          setFailed(true);
        }
        return;
      }
    }
  } finally {
    // In the same step as the last look at the goal: one set later must start this again.
    settling = null;
  }
}

function aim(on: boolean, client: MatrixClient | null): Promise<void> {
  if (!isIOSApp) return Promise.resolve();
  if (goal?.on !== on || goal.client !== client) {
    goal = { on, client };
    // At once, whatever is still being asked of the homeserver: the app may not run for much longer.
    if (!on) {
      stopping = stopPushes();
      stopping.catch(() => {}); // Tried again below.
    }
  }
  if (!on) {
    active = null;
    named = ""; // They're forgotten with the pushes.
    if (failed) setFailed(false);
  }
  return settle();
}

/** Have this account's messages pushed to this device, if they aren't yet. */
export const startPush = (client: MatrixClient): Promise<void> => aim(true, client);

/** Stop pushes to this device, and tell the homeserver. */
export const stopPush = (client: MatrixClient): Promise<void> => aim(false, client);

/** Before signing out: the same, without waiting for long. Signing out ends pushes too. */
export const stopPushToSignOut = (client: MatrixClient): Promise<void> => (isIOSApp ? Promise.race([stopPush(client), sleep(SIGN_OUT_WAIT_MS)]) : Promise.resolve());

/** The session is over: stop pushes here. */
export const forgetPush = (): Promise<void> => (isIOSApp ? Promise.race([aim(false, null), sleep(SIGN_OUT_WAIT_MS)]) : Promise.resolve());
