import { endTurns, takeTurns, type OnSyncKeys } from "./keyWrites";
import { deviceName } from "../native";
import { AutoDiscovery, ClientEvent, HttpApiEvent, SyncState, createClient, type MatrixClient } from "matrix-js-sdk";
import type { ValidatedAuthMetadata } from "matrix-js-sdk";
import { disposeMedia } from "./media";
import { forgetPush, stopPushToSignOut } from "./push";
import { AppKeys, type AppKeysError, gateSyncs, hasAppKeys, startOn } from "./appKeys";
import { appKeysOn } from "./appKeysOn";
import { OAuthSetupError, OAuthTokens, dropPendingSignIn, keepPasswordsHome, discoverOAuth, haltClient, revokeOAuthSession } from "./oauth";
import { cryptoCallbacksFor } from "./verification";
import { tokensSettled } from "./keptTokens";
import { cryptoKeyFor, cryptoPrefix, deviceCryptoBlocked, deviceHasKeys, encryptionHasRun, markStoreOpened, prepareStoreMark, setEncryptionUnavailable } from "./crypto";
import {
  STORAGE_KEY,
  clearSession,
  randomId,
  readSession,
  newCryptoKey,
  newKeys,
  saveSession,
  withSessionLock,
  type Session,
} from "./storage";
import { secureBaseUrl } from "./urls";
import { rememberVersions } from "./serverVersions";
import { rebuildSavedRooms, savedRooms } from "./savedRooms";
import { holdSyncs, keysSaved, nextRetryMs, syncsHeld } from "./syncHold";
import { isLive, refuseSendsWhenStale, refuseWhenStale, trackFreshness } from "./freshness";

export { loadSession, type Session } from "./storage";
export { secureBaseUrl } from "./urls";

/**
 * Turn whatever the person typed ("matrix.org", "https://hs.example.com",
 * or nothing, with a full @user:server ID) into a homeserver base URL.
 *
 * A domain with no .well-known at all is its own homeserver. If it has one
 * that can't be fetched or doesn't check out, we stop rather than guess: the
 * real homeserver may be elsewhere, and guessing would send credentials to
 * the wrong server. The person can then type the homeserver's full URL.
 */
export async function resolveHomeserver(input: string, userId?: string): Promise<string> {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return secureBaseUrl(trimmed);

  const domain = trimmed || userId?.split(":").slice(1).join(":") || "";
  if (!domain) throw new Error("Enter a homeserver, or a full user ID like @you:example.org.");

  const config = await AutoDiscovery.findClientConfig(domain);
  const hs = config["m.homeserver"];
  if (hs?.state === AutoDiscovery.SUCCESS && hs.base_url) return secureBaseUrl(hs.base_url);
  if (hs?.state === AutoDiscovery.PROMPT) return secureBaseUrl(`https://${domain}`);
  throw new Error(
    `Couldn't look up the homeserver for ${domain} (its .well-known/matrix/client is unreachable or invalid). ` +
      `Enter the homeserver's full address, like https://matrix.${domain}, to sign in anyway.`,
  );
}

/** How a homeserver lets people sign in. */
export interface SignInOptions {
  baseUrl: string;
  /** Browser sign-in through the OAuth 2.0 API, if offered and usable. */
  oauth: ValidatedAuthMetadata | null;
  /** Why browser sign-in is offered but can't be used. */
  oauthError?: string;
  password: boolean;
}

/** Resolve what was typed (a homeserver, or a full user ID) and find out how it signs people in. */
export async function probeHomeserver(input: string): Promise<SignInOptions> {
  const trimmed = input.trim();
  const baseUrl = trimmed.startsWith("@") ? await resolveHomeserver("", trimmed) : await resolveHomeserver(trimmed);

  const [oauth, flows] = await Promise.allSettled([discoverOAuth(baseUrl), createClient({ baseUrl }).loginFlows()]);
  if (oauth.status === "rejected" && !(oauth.reason instanceof OAuthSetupError)) throw oauth.reason;
  if (flows.status === "rejected" && oauth.status !== "fulfilled") {
    throw new Error(`Couldn't reach a Matrix homeserver at ${baseUrl}. Check the address.`);
  }
  return {
    baseUrl,
    oauth: oauth.status === "fulfilled" ? oauth.value : null,
    oauthError: oauth.status === "rejected" ? (oauth.reason as Error).message : undefined,
    password: flows.status === "fulfilled" && flows.value.flows.some((f) => f.type === "m.login.password"),
  };
}

export async function loginWithPassword(baseUrl: string, username: string, password: string): Promise<Session> {
  // A redirect could take the password to another server, so none is followed.
  let redirected = false;
  const fetchFn: typeof fetch = async (input, init) => {
    const res = await fetch(input, { ...init, redirect: "manual" });
    redirected = res.type === "opaqueredirect";
    if (redirected) throw new TypeError("redirected");
    return res;
  };
  const res = await createClient({ baseUrl, fetchFn })
    .loginRequest({
      type: "m.login.password",
      identifier: { type: "m.id.user", user: username },
      password,
      initial_device_display_name: deviceName(),
    })
    .catch((err) => {
      if (redirected) throw new Error("This homeserver sends sign-ins on to another address. Aether won't send your password there: enter that server's own address instead.");
      throw err;
    });

  const session: Session = {
    id: randomId(),
    ...newKeys(),
    baseUrl: res.well_known?.["m.homeserver"]?.base_url ? secureBaseUrl(res.well_known["m.homeserver"].base_url) : baseUrl,
    userId: res.user_id,
    accessToken: res.access_token,
    deviceId: res.device_id,
  };
  await withSessionLock(() => {
    saveSession(session);
    dropPendingSignIn();
  });
  return session;
}

export async function loginWithAccessToken(baseUrl: string, accessToken: string): Promise<Session> {
  const token = accessToken.trim();
  const who = await createClient({ baseUrl, accessToken: token }).whoami();
  const session: Session = {
    id: randomId(),
    baseUrl,
    userId: who.user_id,
    accessToken: token,
    deviceId: who.device_id,
    // Not the app's file: another app may have made this device, and have its keys.
    cryptoKey: newCryptoKey(),
  };
  await withSessionLock(() => {
    saveSession(session);
    dropPendingSignIn();
  });
  return session;
}

/** With rooms saved to show, how long to wait on the server before showing them. */
const PATIENCE_MS = 4_000;
const LATE = Symbol("late");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Sessions whose device was found, late, to be free to use encryption here: the client starting again for it needn't ask, that once. */
const allowed = new Map<string, number>();
/** How long after being told to start again a client may take it as still so. */
const ALLOWED_MS = 10_000;
/** When each session's keys were last found to have been used elsewhere. */
const taken = new Map<string, number>();
/** How soon after that the same again isn't just that. */
const TAKEN_MS = 10_000;
function justAllowed(sessionId: string): boolean {
  const at = allowed.get(sessionId);
  allowed.delete(sessionId);
  return at !== undefined && Date.now() - at < ALLOWED_MS;
}
/**
 * Why a client is to be started again: its rooms need fetching afresh (the
 * server refused where they left off, or part of a sync wasn't taken in),
 * the server supports something else, encryption may start, or its message
 * keys couldn't be saved, or something else has used the file they're in.
 */
export type StartAgain = "refused" | "incomplete" | "versions" | "keys" | "unsaved" | "taken";

/** Teardown for each running client: listeners outside the SDK. */
const teardowns = new WeakMap<MatrixClient, () => Promise<void>>();

/**
 * Start syncing a saved session. `onLoggedOut` runs if the session ends
 * underneath us: the homeserver rejects the token (revoked, expired, signed
 * out elsewhere, including on the very first sync), an OAuth refresh is
 * refused, or another tab signs out or in as someone else.
 */
/**
 * How a client may use encryption: "owned" when this tab owns the session's
 * device (see crypto.ts claimDevice), so it may open the crypto store; or a
 * reason it runs without encryption.
 */
export type CryptoMode = "owned" | { without: string };

/** Thrown by startClient when it was stopped (its session ended, or `signal` aborted) before it finished. */
export class StartStopped extends Error {
  constructor() {
    super("The client was stopped while starting.");
  }
}

/** Thrown by startClient when this device's encryption couldn't start, and there are no saved rooms to show meanwhile. */
export class EncryptionNotStarted extends Error {}

/** For a request that's never to be made. */
const never = () => new Promise<void>(() => {});

export async function startClient(
  session: Session,
  onLoggedOut: () => void,
  cryptoMode: CryptoMode = { without: "Encryption isn't running on this device." },
  signal?: AbortSignal,
  /** Start the client again (what's saved for it has changed). False if it won't: once for each reason is enough. */
  onStartAgain?: (why: StartAgain) => boolean,
): Promise<MatrixClient> {
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    // Nothing more goes out with this session's tokens.
    haltClient(client);
    onLoggedOut();
  };

  // OAuth sessions: the SDK refreshes, and OAuthTokens coordinates its
  // refresh grants between tabs (see oauth.ts).
  const tokens = session.oauth ? new OAuthTokens(session, end) : null;
  let syncAfter: Promise<void> | null = null;
  const saved = cryptoMode === "owned" ? savedRooms(session.id) : null;
  let keyFile: AppKeys | null = null;
  const client = createClient({
    ...(saved ? { store: saved.store } : {}),
    fetchFn: refuseWhenStale(
      gateSyncs(rememberVersions(keepPasswordsHome(tokens?.fetch ?? ((input, init) => fetch(input, init))), secureBaseUrl(session.baseUrl), session.id, {
        // The SDK sets itself up by the first answer (threads, say).
        onNewer: () => !ended && !signal?.aborted && onStartAgain?.("versions"),
        patience: saved ? PATIENCE_MS : undefined,
      }), () => keyFile, async () => saved?.store.save(true)),
      () => client,
      () => (syncsHeld(client) ? never() : syncAfter),
    ),
    baseUrl: secureBaseUrl(session.baseUrl),
    accessToken: session.accessToken,
    userId: session.userId,
    deviceId: session.deviceId,
    timelineSupport: true,
    // Secret storage asks for the recovery key only while unlocking with it (verification.ts).
    cryptoCallbacks: cryptoCallbacksFor(() => client),
    // Only what the verification dialog can do: emoji comparison, no QR codes.
    verificationMethods: ["m.sas.v1"],
    ...(session.oauth && tokens
      ? {
          oauthClientId: session.oauth.clientId,
          refreshToken: session.oauth.refreshToken,
          // Saving happens in OAuthTokens, under the session lock, before the SDK sees the tokens.
          onTokenRefresh: () => {},
        }
      : {}),
  });
  tokens?.attach(client);

  client.on(HttpApiEvent.SessionLoggedOut, end);
  client.on(ClientEvent.Sync, (state, _prev, data) => {
    const errcode = (data?.error as { errcode?: string } | undefined)?.errcode;
    if (state === SyncState.Error && errcode === "M_UNKNOWN_TOKEN") end();
  });

  // Other tabs: a sign-out, or a sign-in as someone else, ends this session
  // here too, and stops anything more going out with its tokens. A refresh
  // there gives us its access token at once (our next refresh grant picks up
  // its refresh token too, see OAuthTokens).
  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    const stored = readSession();
    if (!stored || stored.id !== session.id) {
      if (tokens) tokens.end();
      else end();
    } else if (tokens && !ended && stored.accessToken !== client.getAccessToken()) {
      client.setAccessToken(stored.accessToken);
    }
  };
  window.addEventListener("storage", onStorage);
  const untrack = trackFreshness(client, (why) => {
    // Held: what's saved is still good, and it's started again in its own time.
    if (ended || syncsHeld(client)) return true;
    if (saved) rebuildSavedRooms(session.id);
    return onStartAgain?.(why) ?? false;
  });
  if (!refuseSendsWhenStale(client)) throw new Error("This version of the Matrix SDK can't hold messages back.");
  // The SDK saves the rooms every few minutes; a phone may close the app
  // before that, so they're saved as it's put away too: every sync taken in
  // so far, however the connection is now.
  const onHidden = () => {
    // With keys in the app's file, that's done after each sync. (Done here too,
    // the SDK could take this older save for the one of the sync after it.)
    if (document.visibilityState === "hidden" && !keyFile && !ended && isLive(client)) void saved?.store.save(true);
  };
  document.addEventListener("visibilitychange", onHidden);
  // Message keys can't be saved: this client asks for nothing more, and one
  // started in its place takes the same sync in again.
  let retry: ReturnType<typeof setTimeout> | undefined;
  const hold = (reason: string) => {
    if (syncsHeld(client)) return;
    // Also while it's being stopped: the SDK syncs until that's done.
    holdSyncs(client, reason);
    if (ended || signal?.aborted) return;
    retry = setTimeout(() => onStartAgain?.("unsaved"), nextRetryMs(session.id));
  };
  const onFile = (file: AppKeys) => (keyFile = file);
  const onFileLost = (file: { why: string; message: string }) => {
    if (file.why !== "STALE") return onSyncKeys(new Error(file.message));
    // Nothing is wrong: the keys are only newer than what this client knows.
    if (syncsHeld(client)) return;
    holdSyncs(client, "Aether is catching up with this device's encryption keys.");
    void saved?.close();
    if (ended || signal?.aborted) return;
    const last = taken.get(session.id) ?? -Infinity;
    taken.set(session.id, Date.now());
    // At once, but not over and over.
    if (Date.now() - last > TAKEN_MS && onStartAgain?.("taken")) return;
    retry = setTimeout(() => onStartAgain?.("unsaved"), nextRetryMs(session.id));
  };
  const onSyncKeys = (err: Error | null) => {
    if (!err) return keysSaved(session.id);
    hold(`Aether couldn't save the keys to new messages on this device, so it has stopped fetching messages until it can. It keeps trying. (${err.message})`);
    // The SDK goes on to save how far it got, past those keys.
    void saved?.close();
  };
  teardowns.set(client, async () => {
    clearTimeout(retry);
    window.removeEventListener("storage", onStorage);
    document.removeEventListener("visibilitychange", onHidden);
    untrack();
    await saved?.close();
  });

  // Once the session has ended (or the caller gave up), nothing more starts:
  // checked after every step, and a store opened meanwhile is closed again.
  const fence = () => {
    if (ended || signal?.aborted) throw new StartStopped();
  };
  try {
    fence();
    // Both read this device's own databases, so side by side.
    const opened = saved?.open();
    const toShow = opened?.then(async () => !!(await client.store.getSavedSyncToken())).catch(() => false);
    await Promise.all([startCrypto(client, session, cryptoMode, fence, { onSyncKeys, onFailed: hold, onFile, onFileLost }, toShow, (settled) => {
        // Taking in a sync tells the server that messages with room keys in
        // it have arrived, so none is asked for until it's known whether
        // encryption is to have them. If it is, this client never asks: the
        // one started in its place does. Nor does one stopped meanwhile.
        syncAfter = settled.then((blocked) => {
          if (ended || signal?.aborted) return never();
          if (blocked !== null) return;
          if (onStartAgain?.("keys")) allowed.set(session.id, Date.now());
          return never();
        }, never);
      }), opened]);
    fence();
    // Threads: replies kept in their threads (the room's timeline shows
    // their roots), with threaded receipts and notification counts.
    await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true, threadSupport: true });
    fence();
  } catch (err) {
    await stopClient(client);
    throw err;
  }
  return client;
}

/**
 * Open the device's crypto store before the first sync, when this tab owns
 * the device. A failure leaves the client running without encryption, with
 * the reason recorded: encrypted rooms then can't be read or written, and
 * nothing is ever sent unencrypted into them (RoomView checks). If others may
 * have sent this device keys, it then doesn't sync either (`onFailed`), and
 * only shows its saved rooms.
 */
async function startCrypto(client: MatrixClient, session: Session, mode: CryptoMode, fence: () => void, keys: { onSyncKeys: OnSyncKeys; onFailed: (reason: string) => void; onFile: (file: AppKeys) => void; onFileLost: (why: { why: string; message: string }) => void }, toShow?: Promise<boolean>, onLate?: (settled: Promise<string | null>) => void) {
  // Encryption isn't starting, for `why`. No sync either, then, if others may have sent this device keys.
  const without = async (why: string, hasKeys = !!session.keysIn) => {
    setEncryptionUnavailable(client, why);
    // With keys in the app's file, never: whether it has run is for the app to say, and it may not be able to.
    if (!hasKeys && !(await encryptionHasRun(session.id))) return;
    if (!(await toShow)) throw new EncryptionNotStarted(why);
    keys.onFailed(`Aether isn't fetching new messages, as it couldn't keep their keys. It keeps trying. ${why}`);
  };
  if (mode !== "owned") return without(mode.without);
  if (!session.deviceId) {
    if (session.keysIn) return without("This sign-in has no device ID. Sign out and in again.");
    return setEncryptionUnavailable(client, "This sign-in has no device ID. Sign out and in again to use encryption.");
  }
  if (session.keysIn) return startOnFile(client, session, session.deviceId, fence, without, keys);
  // (If the app can't say, this sign-in's own store is still the one it always had.)
  if (appKeysOn() && (await hasAppKeys(session.id).catch(() => false))) {
    return without("This device's encryption keys are in Aether's own file, but its sign-in doesn't say so. Sign out and in again.", true);
  }
  const storageKey = await cryptoKeyFor(session);
  fence();
  if (!storageKey) return setEncryptionUnavailable(client, "This session has been replaced.");
  try {
    // Usually told from this device alone. If the server must say, saved
    // rooms are shown without waiting long for it, or at once if it can't be
    // reached; it's asked until it answers, and encryption starts later.
    let failed = () => {};
    const failedOnce = new Promise<void>((r) => (failed = r));
    const ask = async () => {
      for (let wait = 1_000; ; wait = Math.min(wait * 2, 15_000)) {
        fence();
        try {
          return await deviceCryptoBlocked(client, session);
        } catch (err) {
          // Encryption is optional for a server: an answer, not a failure.
          if ((err as { errcode?: string }).errcode === "M_UNRECOGNIZED") return "This homeserver doesn't support encryption.";
          if (!(await toShow)) throw err;
          failed();
        }
        await sleep(wait);
      }
    };
    const asking = justAllowed(session.id) ? Promise.resolve(null) : ask();
    const late = toShow?.then((yes) => (yes ? Promise.race([failedOnce, sleep(PATIENCE_MS)]).then((): typeof LATE => LATE) : new Promise<never>(() => {})));
    const blocked = await (late ? Promise.race([asking, late]) : asking);
    if (blocked === LATE) {
      onLate?.(
        asking.then((b) => {
          setEncryptionUnavailable(client, b ?? "Encryption is starting.");
          return b;
        }),
      );
      return setEncryptionUnavailable(client, "Aether is still checking this device's encryption keys with the server.");
    }
    fence();
    // Blocked: what could open keys sent to this device isn't here, and never will be, so syncing loses none.
    if (blocked) return setEncryptionUnavailable(client, blocked);
    await prepareStoreMark(session.id);
    fence();
    await client.initRustCrypto({ cryptoDatabasePrefix: cryptoPrefix(session.id), storageKey });
    takeTurns(client, keys.onSyncKeys);
    try {
      await markStoreOpened(session.id);
    } catch (err) {
      // It's running, but a later start couldn't tell that it had: it mustn't sync and publish its keys.
      throw new EncryptionNotStarted((err as Error).message);
    }
  } catch (err) {
    if (err instanceof StartStopped || err instanceof EncryptionNotStarted) throw err;
    fence();
    await without(`Encryption couldn't start: ${(err as Error).message ?? err}`);
  }
}

/**
 * As startCrypto, with the keys in the app's file. Whatever goes wrong, there's
 * no syncing without them, and no others are made: only if the server has just
 * said that this device never had any.
 */
async function startOnFile(client: MatrixClient, session: Session, deviceId: string, fence: () => void, without: (why: string) => Promise<void>, keys: { onSyncKeys: OnSyncKeys; onFile: (file: AppKeys) => void; onFileLost: (why: { why: string; message: string }) => void }) {
  try {
    if (!appKeysOn()) throw new Error("This version of Aether can't use this device's encryption keys. Update Aether.");
    let started = false;
    const open = (mayCreate: boolean) => AppKeys.open({ id: session.id, userId: session.userId, deviceId }, mayCreate, (why) => started && keys.onFileLost(why));
    const file = await open(false).catch(async (err: AppKeysError) => {
      if (err.why !== "MISSING") throw err;
      // It's new, or was closed before it had made any; or they're lost.
      fence();
      const lost = await deviceHasKeys(client, session.userId, deviceId).catch(async (err: { errcode?: string }) => {
        // That it has no encryption now doesn't say that it never had any keys
        // of this device's, nor that none are on their way to it.
        const never = !(await hasAppKeys(session.id)) && !(await encryptionHasRun(session.id));
        if (err.errcode === "M_UNRECOGNIZED" && never) return null;
        throw err;
      });
      fence();
      if (lost === null) return null;
      if (lost) throw new Error("This device's encryption keys are gone from Aether. Sign out and in again to use encryption here.");
      return open(true);
    });
    fence();
    // There are no keys, here or there, and nobody can send any.
    if (!file) return setEncryptionUnavailable(client, "This homeserver doesn't support encryption.");
    // Before it can publish any keys: see above.
    await markStoreOpened(session.id);
    fence();
    const prefix = cryptoPrefix(session.id);
    await startOn(file, prefix, () => client.initRustCrypto({ cryptoDatabasePrefix: prefix, storageKey: new Uint8Array(32) }));
    fence();
    if (file.lost) throw file.lost;
    started = true;
    keys.onFile(file);
    takeTurns(client, keys.onSyncKeys);
  } catch (err) {
    if (err instanceof StartStopped) throw err;
    fence();
    await without(`Encryption couldn't start: ${(err as Error).message ?? err}`);
  }
}

/**
 * Stop a client from startClient and remove its listeners. Resolves once it
 * writes nothing more to this device, so another tab may take over.
 */
export async function stopClient(client: MatrixClient): Promise<void> {
  const written = endTurns(client);
  client.stopClient();
  const teardown = teardowns.get(client);
  teardowns.delete(client);
  await Promise.all([written, teardown?.()]);
}

/**
 * Forget a session locally: stop syncing, drop cached media, and clear the
 * saved session if it is still this one (another tab may have signed in since).
 */
export async function endSessionLocally(client: MatrixClient | null, sessionId: string): Promise<void> {
  if (client) {
    await stopClient(client);
    disposeMedia(client);
  }
  await forgetPush();
  // Clearing marks the device retired; its store is deleted by the tab that
  // owns it (App), or at a later start.
  await withSessionLock(async () => {
    clearSession(sessionId);
    await tokensSettled();
  });
}

/**
 * Sign out: revoke the session where it was issued, then forget it here.
 * Resolves only once the saved session is gone, whether or not the server
 * could be reached.
 */
export async function signOut(client: MatrixClient | null, session: Session): Promise<void> {
  try {
    // While the server still knows this device.
    if (client) await stopPushToSignOut(client);
    if (session.oauth) {
      if (client) await stopClient(client);
      await revokeOAuthSession(session); // Clears the saved session too, under the same lock.
    } else if (client) {
      await client.logout(true);
    } else {
      // None could start here, but the server still has the session.
      await createClient({
        baseUrl: secureBaseUrl(session.baseUrl),
        accessToken: session.accessToken,
        userId: session.userId,
        deviceId: session.deviceId,
        localTimeoutMs: 10_000,
      }).logout(true);
    }
  } finally {
    await endSessionLocally(client, session.id);
  }
}
