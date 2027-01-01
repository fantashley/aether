import { ClientEvent, SyncState, type MatrixClient, type MatrixEvent, type Room, type SyncStateData } from "matrix-js-sdk";
import { SyncApi } from "matrix-js-sdk/lib/sync";
import { useSyncExternalStore } from "react";
import { onSyncsHeld, syncsHeld } from "./syncHold";

// Whether what's on screen can be acted on. The app opens on rooms saved
// earlier (savedRooms.ts), and keeps showing rooms when sync fails: fine to
// read, but a room may have turned encryption on since, or the person been
// removed, or another device changed their account. So until the server has
// been heard, and while sync is failing, nothing is sent, uploaded or
// changed: the composer waits, and the client refuses.

interface Freshness {
  /** There are rooms to show: the saved ones, or a first sync's. */
  opened: boolean;
  /** A sync from the server has been taken in since the app opened. */
  live: boolean;
  /** Live, and sync isn't failing. */
  fresh: boolean;
  /** Rooms the SDK couldn't take in all of, even fetched afresh: not to be acted on until the app starts again. Or, all of them. */
  incomplete: Set<string> | "all";
}
const states = new WeakMap<MatrixClient, Freshness>();

/** Told when the server refuses where a client's saved rooms left off. */
const onRefused = new WeakMap<MatrixClient, () => void>();
/** Told when the SDK fails to take in part of a sync. */
const onIncomplete = new WeakMap<MatrixClient, (roomId?: string) => void>();

/**
 * The SDK moves on past what it fails to take in, mostly only logging it:
 * restoring the saved rooms, a room's events. A room could be left looking
 * unencrypted. All of it goes through these two methods.
 */
let watching = false;
function watchSyncs() {
  if (watching) return;
  watching = true;
  type Method = (this: { client: MatrixClient }, ...args: unknown[]) => Promise<unknown>;
  const proto = SyncApi.prototype as unknown as Record<string, Method>;
  for (const name of ["processSyncResponse", "injectRoomEvents"]) {
    const original = proto[name];
    if (typeof original !== "function") throw new Error("This version of the Matrix SDK can't be followed.");
    proto[name] = async function (...args) {
      try {
        return await original.apply(this, args);
      } catch (err) {
        // Not a look into some other room (peeking), which has a SyncApi of its own.
        if ((this.client as unknown as { syncApi?: unknown }).syncApi === this) {
          onIncomplete.get(this.client)?.(name === "injectRoomEvents" ? (args[0] as Room | null)?.roomId : undefined);
        }
        throw err;
      }
    };
  }
}

/**
 * Follow a client's freshness, from before it starts. `startAgain`: rooms
 * can't be caught up from what's here (the server refuses where they left
 * off, or part of a sync wasn't taken in), so they need fetching afresh. If
 * it says it will, nothing may be changed until then. If it won't (it has
 * once already for that), what's missing stays missing: nothing may be
 * changed in that room, or anywhere if there's no telling which.
 */
export function trackFreshness(client: MatrixClient, startAgain: (why: "refused" | "incomplete") => boolean = () => false): () => void {
  const f: Freshness = { opened: false, live: false, fresh: false, incomplete: new Set() };
  states.set(client, f);
  watchSyncs();
  let over = false;
  const giveUp = (why: "refused" | "incomplete") => {
    if (over || !startAgain(why)) return false;
    over = true;
    f.fresh = false;
    return true;
  };
  onIncomplete.set(client, (roomId) => {
    if (over || giveUp("incomplete") || f.incomplete === "all") return;
    if (roomId) f.incomplete.add(roomId);
    else f.incomplete = "all";
  });
  onRefused.set(client, () => f.opened && !f.live && giveUp("refused"));
  const onSync = (state: SyncState, _prev: SyncState | null, data?: SyncStateData) => {
    if (state === SyncState.Prepared && data?.fromCache) {
      f.opened = true;
      return;
    }
    if (over) return;
    if (state === SyncState.Prepared || state === SyncState.Syncing) f.opened = f.live = f.fresh = true;
    // One dropped request isn't failing yet (Reconnecting).
    else if (state !== SyncState.Reconnecting) f.fresh = false;
  };
  client.on(ClientEvent.Sync, onSync);
  return () => {
    over = true;
    f.fresh = false;
    onIncomplete.delete(client);
    onRefused.delete(client);
    client.off(ClientEvent.Sync, onSync);
  };
}

/** Whether there are rooms to show, however the connection is. */
export const hasOpened = (client: MatrixClient) => states.get(client)?.opened ?? false;
/** Whether the server has been heard since the app opened. */
export const isLive = (client: MatrixClient) => states.get(client)?.live ?? false;
/** Whether some of a room (or of any room) couldn't be taken in, for as long as this client runs. */
export function isIncomplete(client: MatrixClient, roomId?: string): boolean {
  const incomplete = states.get(client)?.incomplete;
  return incomplete === "all" || (!!roomId && !!incomplete?.has(roomId));
}
/** Whether rooms, or the one given, are current enough to act on. (A client that isn't followed, in a test, is.) */
export const isFresh = (client: MatrixClient, roomId?: string) => (states.get(client)?.fresh ?? true) && !syncsHeld(client) && !isIncomplete(client, roomId);

/** `isFresh`, kept up to date. */
export const useFresh = (client: MatrixClient, roomId?: string) => useFreshness(client, (c) => isFresh(c, roomId));
/** `isIncomplete`, kept up to date. */
export const useIncomplete = (client: MatrixClient, roomId?: string) => useFreshness(client, (c) => isIncomplete(c, roomId));
/** `hasOpened`, kept up to date. */
export const useOpened = (client: MatrixClient) => useFreshness(client, hasOpened);
/** `isLive`, kept up to date. */
export const useLive = (client: MatrixClient) => useFreshness(client, isLive);

function useFreshness(client: MatrixClient, read: (client: MatrixClient) => boolean): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (!states.has(client)) return () => {};
      client.on(ClientEvent.Sync, onChange);
      const unhold = onSyncsHeld(onChange);
      return () => {
        client.off(ClientEvent.Sync, onChange);
        unhold();
      };
    },
    () => read(client),
  );
}

export class NotFresh extends Error {
  constructor() {
    super("Aether is still catching up with the server. Try again in a moment.");
  }
}

/** Throws unless rooms are current enough to act on. */
export function assertFresh(client: MatrixClient, roomId?: string) {
  if (!isFresh(client, roomId)) throw new NotFresh();
}

/** What changes rooms or the account, or uploads: decided on what's shown, so refused while that's out of date. */
const CHANGES = [
  /\/_matrix\/media\/[^/]+\/(upload|create)/,
  /\/_matrix\/client\/[^/]+\/(createRoom|join\/|knock\/|profile\/)/,
  /\/_matrix\/client\/[^/]+\/user\/[^/]+\/(account_data|rooms)\//,
  /\/_matrix\/client\/[^/]+\/pushrules\//,
  // Reading a room up to a message, or typing, says nothing that could be out of date.
  /\/_matrix\/client\/[^/]+\/rooms\/[^/]+\/(?!receipt\/|read_markers|typing\/)/,
];

/**
 * `send`, refusing changes while the client isn't fresh. As a server would:
 * the SDK takes a thrown error for a bad connection, and sends the same
 * again later, over what has changed since. `syncAfter`: what a sync has to
 * wait for, if anything.
 */
export function refuseWhenStale(send: typeof fetch, client: () => MatrixClient, syncAfter: () => Promise<void> | null = () => null): typeof fetch {
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = input instanceof Request ? input.url : String(input);
    if (method !== "GET" && CHANGES.some((c) => c.test(url)) && !isFresh(client(), roomIn(url))) {
      return new Response(JSON.stringify({ errcode: "AETHER_NOT_FRESH", error: new NotFresh().message }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    }
    const before = SYNC.test(url) ? syncAfter() : null;
    if (before) await orAborted(before, init?.signal);
    const res = await send(input, init);
    if (res.status === 400 && /\/_matrix\/client\/[^/]+\/sync\?(.*&)?since=/.test(url)) onRefused.get(client())?.();
    return res;
  };
}

const SYNC = /\/_matrix\/client\/[^/]+\/sync(\?|$)/;

function orAborted(promise: Promise<void>, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** The room a request is about, if it's in its path. */
function roomIn(url: string): string | undefined {
  const id = /\/_matrix\/client\/[^/]+\/(?:(?:user\/[^/]+\/)?rooms|pushrules\/[^/]+\/room)\/([^/?]+)/.exec(url)?.[1];
  return id && decodeURIComponent(id);
}

/** Resolves once the client is fresh; false if it isn't within `ms`. */
export function whenFresh(client: MatrixClient, ms: number): Promise<boolean> {
  if (isFresh(client)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      client.off(ClientEvent.Sync, onSync);
      resolve(ok);
    };
    const onSync = () => isFresh(client) && done(true);
    const timer = setTimeout(() => done(false), ms);
    client.on(ClientEvent.Sync, onSync);
  });
}

/**
 * Refuse room messages where the SDK decides whether to encrypt them: past
 * that, one could go out unencrypted as the first sync says not to. False
 * if this SDK has no such place: then don't use saved rooms.
 */
export function refuseSendsWhenStale(client: MatrixClient): boolean {
  const sdk = client as unknown as { encryptEventIfNeeded?: (...args: unknown[]) => Promise<void> };
  const original = sdk.encryptEventIfNeeded;
  if (typeof original !== "function") return false;
  sdk.encryptEventIfNeeded = async (...args) => {
    assertFresh(client, (args[1] as Room | undefined)?.roomId ?? (args[0] as MatrixEvent).getRoomId());
    return original.apply(client, args);
  };
  return true;
}
