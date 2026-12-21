import { AutoDiscovery, ClientEvent, HttpApiEvent, SyncState, createClient, type MatrixClient } from "matrix-js-sdk";
import type { ValidatedAuthMetadata } from "matrix-js-sdk";
import { disposeMedia } from "./media";
import { OAuthSetupError, OAuthTokens, discoverOAuth, haltClient, revokeOAuthSession } from "./oauth";
import { cryptoCallbacksFor } from "./verification";
import { cryptoKeyFor, cryptoPrefix, deviceCryptoBlocked, markStoreOpened, setEncryptionUnavailable } from "./crypto";
import {
  STORAGE_KEY,
  clearSession,
  randomId,
  readSession,
  newCryptoKey,
  saveSession,
  withSessionLock,
  type Session,
} from "./storage";
import { secureBaseUrl } from "./urls";

export { loadSession, type Session } from "./storage";
export { secureBaseUrl } from "./urls";

const DEVICE_NAME = "Aether (web)";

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
  const res = await createClient({ baseUrl }).loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: username },
    password,
    initial_device_display_name: DEVICE_NAME,
  });

  const session: Session = {
    id: randomId(),
    cryptoKey: newCryptoKey(),
    baseUrl: res.well_known?.["m.homeserver"]?.base_url ? secureBaseUrl(res.well_known["m.homeserver"].base_url) : baseUrl,
    userId: res.user_id,
    accessToken: res.access_token,
    deviceId: res.device_id,
  };
  await withSessionLock(() => saveSession(session));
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
    cryptoKey: newCryptoKey(),
  };
  await withSessionLock(() => saveSession(session));
  return session;
}

/** Teardown for each running client: listeners outside the SDK. */
const teardowns = new WeakMap<MatrixClient, () => void>();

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

export async function startClient(
  session: Session,
  onLoggedOut: () => void,
  cryptoMode: CryptoMode = { without: "Encryption isn't running on this device." },
  signal?: AbortSignal,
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
  const client = createClient({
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
          fetchFn: tokens.fetch,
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
  teardowns.set(client, () => window.removeEventListener("storage", onStorage));

  // Once the session has ended (or the caller gave up), nothing more starts:
  // checked after every step, and a store opened meanwhile is closed again.
  const fence = () => {
    if (ended || signal?.aborted) throw new StartStopped();
  };
  try {
    fence();
    await startCrypto(client, session, cryptoMode, fence);
    fence();
    // Threads: replies kept in their threads (the room's timeline shows
    // their roots), with threaded receipts and notification counts.
    await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true, threadSupport: true });
    fence();
  } catch (err) {
    stopClient(client);
    throw err;
  }
  return client;
}

/**
 * Open the device's crypto store before the first sync, when this tab owns
 * the device. A failure leaves the client running without encryption, with
 * the reason recorded: encrypted rooms then can't be read or written, and
 * nothing is ever sent unencrypted into them (RoomView checks).
 */
async function startCrypto(client: MatrixClient, session: Session, mode: CryptoMode, fence: () => void) {
  if (mode !== "owned") return setEncryptionUnavailable(client, mode.without);
  if (!session.deviceId) {
    return setEncryptionUnavailable(client, "This sign-in has no device ID. Sign out and in again to use encryption.");
  }
  const storageKey = await cryptoKeyFor(session);
  fence();
  if (!storageKey) return setEncryptionUnavailable(client, "This session has been replaced.");
  try {
    const blocked = await deviceCryptoBlocked(client, session);
    fence();
    if (blocked) return setEncryptionUnavailable(client, blocked);
    await client.initRustCrypto({ cryptoDatabasePrefix: cryptoPrefix(session.id), storageKey });
    markStoreOpened(session.id);
  } catch (err) {
    if (err instanceof StartStopped) throw err;
    setEncryptionUnavailable(client, `Encryption couldn't start: ${(err as Error).message ?? err}`);
  }
}

/** Stop a client from startClient and remove its listeners. */
export function stopClient(client: MatrixClient) {
  client.stopClient();
  teardowns.get(client)?.();
  teardowns.delete(client);
}

/**
 * Forget a session locally: stop syncing, drop cached media, and clear the
 * saved session if it is still this one (another tab may have signed in since).
 */
export async function endSessionLocally(client: MatrixClient | null, sessionId: string): Promise<void> {
  if (client) {
    stopClient(client);
    disposeMedia(client);
  }
  // Clearing marks the device retired; its store is deleted by the tab that
  // owns it (App), or at a later start.
  await withSessionLock(() => clearSession(sessionId));
}

/**
 * Sign out: revoke the session where it was issued, then forget it here.
 * Resolves only once the saved session is gone, whether or not the server
 * could be reached.
 */
export async function signOut(client: MatrixClient | null, session: Session): Promise<void> {
  try {
    if (session.oauth) {
      if (client) stopClient(client);
      await revokeOAuthSession(session); // Clears the saved session too, under the same lock.
    } else if (client) {
      await client.logout(true);
    }
  } finally {
    await endSessionLocally(client, session.id);
  }
}
