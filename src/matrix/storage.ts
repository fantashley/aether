import { forgetTokens, keptTokens } from "./keptTokens";
import { appKeysOn } from "./appKeysOn";
import { secureBaseUrl, secureUrl } from "./urls";

export const STORAGE_KEY = "aether.session";
/** What the session's server supports, as last heard (serverVersions.ts). */
export const VERSIONS_KEY = "aether.serverVersions";
/** Set for a session with its keys in the app's file, until that has been deleted. */
export const APP_KEYS_MARK = "aether.crypto.file.";
const LOCK_NAME = "aether.session";

/**
 * Run `fn` holding the origin-wide session lock. Every change to the saved
 * session goes through it (sign-ins, refreshes, revocation, clearing), so a
 * refresh in one tab can never overwrite a sign-in or sign-out from another.
 * Browsers without Web Locks run `fn` directly; they can't hold an OAuth
 * session (see oauthSupported), so nothing there needs coordinating.
 */
export function withSessionLock<T>(fn: () => T | Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(LOCK_NAME, { mode: "exclusive" }, async () => fn()) as Promise<T>;
  }
  return Promise.resolve().then(fn);
}

/** What an OAuth (next-gen auth) session needs to refresh and revoke its tokens. */
export interface OAuthGrant {
  issuer: string;
  clientId: string;
  refreshToken?: string;
  /** When the access token expires, in ms since the epoch, if the issuer said. */
  expiresAt?: number;
  /** When the tokens were last refreshed, in ms since the epoch, which says which copy is the latest (keptTokens.ts). */
  refreshedAt?: number;
  tokenEndpoint: string;
  revocationEndpoint: string;
  /** The issuer's account management page, if it has one. */
  accountUrl?: string;
}

export interface Session {
  /** Identifies this sign-in across tabs, so a tab can tell a refreshed session from a different one. */
  id: string;
  baseUrl: string;
  userId: string;
  accessToken: string;
  deviceId?: string;
  oauth?: OAuthGrant;
  /**
   * The key of this device's encrypted crypto store (32 bytes, base64; see
   * crypto.ts). Next to the access token, so it adds no new exposure: it
   * protects a copy of the store taken without this record.
   */
  cryptoKey?: string;
  /**
   * The device's keys are in the app's file (appKeys.ts), and nowhere else.
   * Settled when signing in, for good: if they aren't there, there's no
   * encryption and no syncing, rather than other keys in another place.
   */
  keysIn?: "file";
}

/** Where a new device's message keys are to be kept, as saved in its session. */
export const newKeys = (): Pick<Session, "cryptoKey" | "keysIn"> => (appKeysOn() ? { keysIn: "file" } : { cryptoKey: newCryptoKey() });

/** A base64 crypto store key, if it is one: exactly 32 bytes. */
function parseKey(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  try {
    return atob(v).length === 32 ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A new crypto store key, as saved in a session. */
export function newCryptoKey(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

export function randomId(bytes = 16): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function parseGrant(v: unknown): OAuthGrant | undefined {
  if (!v || typeof v !== "object") return undefined;
  const g = v as Record<string, unknown>;
  const issuer = str(g.issuer);
  const clientId = str(g.clientId);
  const tokenEndpoint = str(g.tokenEndpoint);
  const revocationEndpoint = str(g.revocationEndpoint);
  if (!issuer || !clientId || !tokenEndpoint || !revocationEndpoint) throw new Error("incomplete OAuth session");
  // Re-check what we send tokens to, in case storage was tampered with or the rules changed.
  secureUrl(tokenEndpoint, "token endpoint", { allowQuery: true });
  secureUrl(revocationEndpoint, "revocation endpoint", { allowQuery: true });
  const accountUrl = str(g.accountUrl);
  return {
    issuer,
    clientId,
    refreshToken: str(g.refreshToken),
    expiresAt: typeof g.expiresAt === "number" ? g.expiresAt : undefined,
    refreshedAt: typeof g.refreshedAt === "number" ? g.refreshedAt : undefined,
    tokenEndpoint,
    revocationEndpoint,
    accountUrl: accountUrl && accountUrl.startsWith("https://") ? accountUrl : undefined,
  };
}

/** The saved session, or null. Never clears anything: a bad record is simply ignored. */
export function readSession(): Session | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Record<string, unknown>;
    const baseUrl = str(s.baseUrl);
    const userId = str(s.userId);
    const keysIn = s.keysIn === "file" ? s.keysIn : undefined;
    const accessToken = str(keysIn ? s.fileToken : s.accessToken);
    if (!baseUrl || !userId || !accessToken) return null;
    const deviceId = str(s.deviceId);
    return {
      // Records from before OAuth support have no id: derive a stable one,
      // so every tab agrees on it without writing anything back.
      id: str(s.id) ?? `legacy:${userId}:${deviceId ?? ""}`,
      baseUrl: secureBaseUrl(baseUrl),
      userId,
      accessToken,
      deviceId,
      oauth: parseGrant(s.oauth),
      cryptoKey: keysIn ? undefined : parseKey(s.cryptoKey),
      keysIn,
    };
  } catch {
    return null;
  }
}

/** Load the saved session at startup, discarding a record we can't use. */
export function loadSession(): Session | null {
  const session = readSession();
  if (!session && localStorage.getItem(STORAGE_KEY) !== null && !retiredStub()) localStorage.removeItem(STORAGE_KEY);
  return session;
}

/**
 * In the app, before the session is first read: take the latest tokens from
 * its own file, if the web view was closed before it had saved them too.
 */
export async function recoverTokens(): Promise<void> {
  const kept = await keptTokens();
  if (!kept) return;
  await withSessionLock(() => {
    const stored = readSession();
    if (stored?.id !== kept.sessionId || !stored.oauth) return forgetTokens(kept.sessionId);
    if (kept.refreshedAt <= (stored.oauth.refreshedAt ?? 0)) return;
    const { accessToken, refreshToken, expiresAt, refreshedAt } = kept;
    saveSession({ ...stored, accessToken, oauth: { ...stored.oauth, refreshToken, expiresAt, refreshedAt } });
  });
}

export function saveSession(session: Session) {
  // A different session saved over this one retires its device (see below).
  const current = readSession();
  if (current && current.id !== session.id) {
    markRetired(current.id);
    localStorage.removeItem(VERSIONS_KEY);
    forgetTokens(current.id);
  }
  const stub = retiredStub();
  if (stub) tryMarkRetired(stub);
  // An earlier version would make new keys for a device that has its keys in the
  // app's file. Without a token where it looks for one, it takes it for no session.
  if (session.keysIn) localStorage.setItem(APP_KEYS_MARK + session.id, "1");
  const { accessToken, ...rest } = session;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session.keysIn ? { ...rest, fileToken: accessToken } : session));
}

/**
 * Forget the saved session. With an id, only if it is still that session:
 * another tab may have signed in to a different one since.
 */
export function clearSession(id?: string) {
  if (id !== undefined) {
    const current = readSession();
    if (current && current.id !== id) return;
  }
  const current = readSession();
  if (current) retireAndForget(current.id);
  else if (!retiredStub()) localStorage.removeItem(STORAGE_KEY);
}

/**
 * Remove a session's credentials, recording its device as retired first.
 * Never throws, and always removes the credentials: when storage is too
 * full for a marker, the record is replaced by a smaller one that holds
 * only the id (no tokens, no key); failing that, it is removed outright.
 */
export function retireAndForget(sessionId: string) {
  forgetTokens(sessionId);
  localStorage.removeItem(VERSIONS_KEY);
  if (tryMarkRetired(sessionId)) return void localStorage.removeItem(STORAGE_KEY);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ retired: sessionId }));
  } catch {
    localStorage.removeItem(STORAGE_KEY);
  }
}

/** The id in a retirement-only record left where the session was, if that's what's saved. */
function retiredStub(): string | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as { retired?: unknown } | null;
    return typeof v?.retired === "string" ? v.retired : undefined;
  } catch {
    return undefined;
  }
}

function tryMarkRetired(sessionId: string): boolean {
  try {
    markRetired(sessionId);
    return true;
  } catch {
    return false;
  }
}

// A session that is signed out or replaced leaves a device whose crypto store
// must go (crypto.ts). It is marked retired here, before the record goes, so
// that a tab closed at the wrong moment leaves a marker, not an orphan. One
// key per session, so tabs marking and unmarking at once can't lose a marker.

const RETIRED_PREFIX = "aether.crypto.retired.";

export function markRetired(sessionId: string) {
  localStorage.setItem(RETIRED_PREFIX + sessionId, "1");
}

/**
 * Forget that a session's device is retired, once its store is gone. An
 * id-only record of it in the session's place is removed too, under the
 * session lock, so a sign-in saved meanwhile in another tab is never
 * removed in its stead.
 */
export async function unmarkRetired(sessionId: string): Promise<void> {
  localStorage.removeItem(RETIRED_PREFIX + sessionId);
  if (retiredStub() !== sessionId) return;
  await withSessionLock(() => {
    if (retiredStub() === sessionId) localStorage.removeItem(STORAGE_KEY);
  });
}

export function retiredSessionIds(): string[] {
  const stub = retiredStub();
  const ids: string[] = stub ? [stub] : [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(RETIRED_PREFIX)) ids.push(k.slice(RETIRED_PREFIX.length));
  }
  return [...new Set(ids)];
}
