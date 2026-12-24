// Your own profile: the display name and picture shown for you everywhere.
import { EventType, RoomStateEvent, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import { useSyncExternalStore } from "react";
import { isSafeImageType, uploadFile } from "./media";
import { cleanAvatar, MAX_AVATAR_BYTES, SettingsError } from "./roomSettings";

/** The longest display name allowed (the spec's limit for one is 256 code points, Synapse's 256). */
export const MAX_DISPLAY_NAME = 256;

export interface Profile {
  displayName: string | null;
  avatarUrl: string | null;
}

/** How long to wait, after one of our member events changes, before asking the server (a change touches every room). */
export const REFRESH_DELAY_MS = 500;
/** How long to wait before asking again when reading the profile failed. */
export const RETRY_MS = 30_000;

/**
 * One store per signed-in client, shared by everything showing your
 * profile. The SDK doesn't tell the client when your own profile changes
 * (its own User object isn't re-emitted), so the store keeps it: set from
 * our own saves, and read again from the server when one of our member
 * events changes (another device's change reaches every room that way).
 */
interface Store {
  profile: Profile;
  listeners: Set<() => void>;
  /** Bumped by every save, so a read begun before one can't overwrite it. */
  writes: number;
  /** Bumped by every read, so only the newest one lands. */
  reads: number;
  stop: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
  retry: ReturnType<typeof setTimeout> | null;
  /** For useSyncExternalStore: the same functions every render, or React would subscribe afresh each time. */
  subscribe(listener: () => void): () => void;
  snapshot(): Profile;
}
const stores = new WeakMap<MatrixClient, Store>();

function storeFor(client: MatrixClient): Store {
  let s = stores.get(client);
  if (!s) {
    const u = client.getUser(client.getUserId()!);
    const store: Store = {
      profile: { displayName: u?.displayName || null, avatarUrl: u?.avatarUrl || null },
      listeners: new Set(),
      writes: 0,
      reads: 0,
      stop: null,
      timer: null,
      retry: null,
      subscribe: (listener) => {
        store.listeners.add(listener);
        if (!store.stop) start(client, store);
        return () => {
          store.listeners.delete(listener);
          if (!store.listeners.size) {
            store.stop?.();
            store.stop = null;
          }
        };
      },
      snapshot: () => store.profile,
    };
    s = store;
    stores.set(client, s);
  }
  return s;
}

function set(store: Store, profile: Profile) {
  if (profile.displayName === store.profile.displayName && profile.avatarUrl === store.profile.avatarUrl) return;
  store.profile = profile;
  for (const l of store.listeners) l();
}

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/** Read the profile from the server, unless a save or a newer read gets there first. */
export function refreshProfile(client: MatrixClient): Promise<void> {
  const store = storeFor(client);
  const read = ++store.reads;
  const writes = store.writes;
  // This read replaces any retry still waiting.
  if (store.retry) clearTimeout(store.retry);
  store.retry = null;
  return client.getProfileInfo(client.getUserId()!).then(
    (p) => {
      if (read !== store.reads || writes !== store.writes) return;
      set(store, { displayName: text(p.displayname), avatarUrl: text(p.avatar_url) });
    },
    () => {
      // Failed: try again later, while something still shows the profile (and nothing newer has asked).
      if (read !== store.reads || !store.stop || store.retry) return;
      store.retry = setTimeout(() => {
        store.retry = null;
        if (store.stop) void refreshProfile(client);
      }, RETRY_MS);
    },
  );
}

function start(client: MatrixClient, store: Store) {
  const me = client.getUserId()!;
  const onState = (event: MatrixEvent) => {
    if (event.getType() !== EventType.RoomMember || event.getStateKey() !== me) return;
    if (store.timer) clearTimeout(store.timer);
    store.timer = setTimeout(() => {
      store.timer = null;
      void refreshProfile(client);
    }, REFRESH_DELAY_MS);
  };
  client.on(RoomStateEvent.Events, onState);
  store.stop = () => {
    client.off(RoomStateEvent.Events, onState);
    if (store.timer) clearTimeout(store.timer);
    if (store.retry) clearTimeout(store.retry);
    store.timer = null;
    store.retry = null;
  };
  // After `stop` is set: a failed read retries only while the store is running.
  void refreshProfile(client);
}

/** Your profile, kept up to date. */
export function useOwnProfile(client: MatrixClient): Profile {
  const store = storeFor(client);
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

/** Change your display name, everywhere. */
export async function saveDisplayName(client: MatrixClient, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) throw new SettingsError("Enter a name.");
  if ([...trimmed].length > MAX_DISPLAY_NAME) throw new SettingsError(`Keep it to ${MAX_DISPLAY_NAME} characters or fewer.`);
  await client.setDisplayName(trimmed);
  const store = storeFor(client);
  store.writes++;
  set(store, { ...store.profile, displayName: trimmed });
}

/** Set your picture. Profiles are public, so it isn't encrypted. */
export async function saveProfilePicture(client: MatrixClient, file: File): Promise<void> {
  if (!isSafeImageType(file.type)) throw new SettingsError("Pick a PNG, JPEG, GIF, WebP, AVIF or BMP image.");
  if (file.size > MAX_AVATAR_BYTES) throw new SettingsError("Pick an image of 10 MB or less.");
  const url = await uploadFile(client, await cleanAvatar(file));
  await client.setAvatarUrl(url);
  const store = storeFor(client);
  store.writes++;
  set(store, { ...store.profile, avatarUrl: url });
}

/** Remove your picture. */
export async function removeProfilePicture(client: MatrixClient): Promise<void> {
  await client.setAvatarUrl("");
  const store = storeFor(client);
  store.writes++;
  set(store, { ...store.profile, avatarUrl: null });
}
