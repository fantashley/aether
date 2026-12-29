import { useSyncExternalStore } from "react";
import type { IPusherRequest, MatrixClient } from "matrix-js-sdk";
import { deviceName, isIOSApp, pushToken, stopPushes } from "../native";

// Notifications while the app on an iPhone or iPad isn't open. The homeserver
// tells a gateway about each message its push rules say to notify about, and
// the gateway has Apple's push service show it. In an encrypted room the
// homeserver can't read who is mentioned, so by default that's every message.

/** Has the key to send to Aether through Apple, whichever homeserver asks. */
const GATEWAY = "https://matrix.fantashley.com/_matrix/push/v1/notify";
/** What the gateway calls builds that use Apple's server for development, and all others. */
const appId = (sandbox: boolean) => (sandbox ? "com.fantashley.aether.ios.dev" : "com.fantashley.aether.ios");

/** The gateway sends this on to Apple, with the room's and event's IDs. Nothing of the message goes with it. */
const PAYLOAD = { aps: { alert: { body: "New message" }, sound: "default" } };

/** How long to wait for Apple, which may answer only once there's a connection. */
const TOKEN_WAIT_MS = 30_000;

/** What the homeserver was last asked to push to, kept to undo it. `on`: it said yes. */
interface Pusher {
  userId: string | null;
  pushkey: string;
  appId: string;
  on: boolean;
}

const SAVED = "aether.push";
const saved = (): Pusher | null => {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? "null");
  } catch {
    return null;
  }
};
const save = (pusher: Pusher) => localStorage.setItem(SAVED, JSON.stringify(pusher));

/** Whether this account's messages are pushed to this device. */
export function pushing(client: MatrixClient): boolean {
  if (!isIOSApp) return false;
  const pusher = saved();
  return !!pusher?.on && pusher.userId === client.getUserId();
}

/** Who pushes are on for, or being turned on for: each time a new object. */
let using: { client: MatrixClient } | null = null;
/** Turning them off, which has to be done before they're turned on again. */
let stopping: Promise<unknown> = Promise.resolve();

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

const within = <T>(ms: number, what: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([what, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("No answer")), ms)))]).finally(() => clearTimeout(timer));
};

/** Have this account's messages pushed to this device. Once that's done, does nothing until the app starts again, or it's turned off. */
export async function startPush(client: MatrixClient): Promise<void> {
  if (!isIOSApp || using?.client === client) return;
  const mine = (using = { client });
  const over = () => using !== mine;
  try {
    await stopping;
    if (over()) return;
    const { token, sandbox } = await within(TOKEN_WAIT_MS, pushToken());
    if (over()) return;
    const pusher: Pusher = { userId: client.getUserId(), pushkey: token, appId: appId(sandbox), on: true };
    const before = saved();
    const same = !!before && before.pushkey === pusher.pushkey && before.appId === pusher.appId && before.userId === pusher.userId;
    if (!same) {
      if (before) await client.removePusher(before.pushkey, before.appId).catch(() => {});
      if (over()) return;
      // Before it's asked for: the homeserver may do it, and its answer be lost.
      save({ ...pusher, on: false });
    }
    await client.setPusher({
      kind: "http",
      app_id: pusher.appId,
      pushkey: pusher.pushkey,
      app_display_name: "Aether",
      device_display_name: deviceName(),
      lang: navigator.language || "en",
      // Not anyone else's who was signed in here.
      append: false,
      data: { url: GATEWAY, format: "event_id_only", default_payload: PAYLOAD } as IPusherRequest["data"],
    });
    if (over()) {
      // Turned off meanwhile, which this may have come after; unless it's on again by now, with the same token.
      if (!using) await client.removePusher(pusher.pushkey, pusher.appId).catch(() => {});
      return;
    }
    save(pusher);
    setFailed(false);
  } catch (err) {
    if (over()) return;
    using = null; // To be tried again.
    console.warn("Couldn't turn on push notifications", err);
    setFailed(true);
  }
}

/**
 * Stop pushes on this device, whether or not the homeserver can be told:
 * Apple then refuses them, and the gateway has the homeserver give up.
 */
export async function forgetPush(): Promise<void> {
  if (!isIOSApp || (!using && !saved())) return;
  using = null;
  localStorage.removeItem(SAVED);
  setFailed(false);
  await stopPushes().catch(() => {});
}

/** Stop pushes, and tell the homeserver. */
export function stopPush(client: MatrixClient): Promise<void> {
  const pusher = saved();
  const stop = Promise.all([forgetPush(), pusher && client.removePusher(pusher.pushkey, pusher.appId).catch(() => {})]).then(() => {});
  stopping = Promise.all([stopping, stop]);
  return stop;
}
