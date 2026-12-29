/**
 * Admin access to the homeserver, for the server admin view: asked for when
 * the view is opened, apart from being signed in, and given up when it closes.
 *
 * Synapse has no read-only admin rights: the token can do anything on the
 * server. So it's never part of the saved session, and never stored. It lives
 * in this module, only as long as the view does, and `AdminAccess.read` is all
 * that uses it, for the three pages in PAGES. A homeserver's proxy can hold it
 * to those too.
 *
 * Flow: `adminReachable` → `beginAdminAccess` sends the browser to the issuer,
 * asking for the admin scope with no device → it redirects back with
 * `?admin_callback=<issuer key>` → `captureAdminCallback` takes the answer out
 * of the URL and `finishAdminAccess` exchanges it → `adminState` is "ready"
 * until `endAdminAccess`.
 */
import { OAuth2, OAuth2HTTPError, createClient, type ValidatedAuthMetadata } from "matrix-js-sdk";
import { isNative } from "../native";
import {
  OAuthSetupError,
  SignInRefused,
  browserAdapter,
  clientIdFor,
  codeFrom,
  discoverOAuth,
  forgetClient,
  issuerKeyFor,
  metadataFor,
  noRedirectFetch,
  oauthSupported,
  sendsIssuer,
  type Awaited,
  type OAuthCallback,
  type SignInAdapter,
} from "./oauth";
import { randomId, readSession, type Session } from "./storage";

const PENDING_KEY = "aether.admin.pending";
/** No device: it's not another place you're signed in. Synapse wants the first scope with the second. */
export const ADMIN_SCOPE = "urn:matrix:client:api:* urn:synapse:admin:*";
/** Unused this long, admin access is given up. */
export const IDLE_MS = 15 * 60_000;
/** Renew a token this long before it expires. */
const EXPIRY_MARGIN_MS = 30_000;

const PAGES = {
  version: "/_synapse/admin/v1/server_version",
  users: "/_synapse/admin/v2/users",
  rooms: "/_synapse/admin/v1/rooms",
} as const;
export type AdminPage = keyof typeof PAGES;

/** Something to tell the person, as it is. */
export class AdminError extends Error {}

// ---------------------------------------------------------------------------
// Whether to offer it

/** The saved session, if admin access can be asked for with it: browser sign-in, in a browser. */
function eligible(): (Session & { oauth: NonNullable<Session["oauth"]> }) | null {
  const session = isNative || !oauthSupported() ? null : readSession();
  return session?.oauth ? { ...session, oauth: session.oauth } : null;
}

function pageUrl(baseUrl: string, page: AdminPage, query: Record<string, string> = {}): string {
  return `${baseUrl.replace(/\/+$/, "")}${PAGES[page]}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ""}`;
}

/** Nothing kept by the browser, nothing sent along, no going elsewhere. */
const CAREFUL: RequestInit = { method: "GET", redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" };

/**
 * Whether this homeserver's admin pages can be reached from here. It says
 * nothing about you: only the sign-in server knows who is an admin, and only
 * says when asked for access. Asks without a token, and expects to be refused
 * the way Synapse does it.
 */
export async function adminReachable(signal?: AbortSignal): Promise<boolean> {
  const session = eligible();
  if (!session) return false;
  try {
    const res = await fetch(pageUrl(session.baseUrl, "users", { limit: "1" }), { ...CAREFUL, signal });
    return res.status === 401 && (await res.json())?.errcode === "M_MISSING_TOKEN";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Asking for it

interface Pending extends Awaited {
  v: 1;
  sessionId: string;
  userId: string;
  baseUrl: string;
  clientId: string;
  codeVerifier: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
}

/** Registered apart from Aether's sign-in, so the sign-in server names what's being asked for. */
export const adminAdapter: SignInAdapter = {
  redirectUri: (issuerKey) => `${location.origin}/?admin_callback=${issuerKey}`,
  registration: (redirectUri) => ({ ...browserAdapter.registration(redirectUri), client_name: "Aether server admin" }),
  launch: (url) => location.assign(url),
};

/** Leave for the sign-in server, to ask for admin access. */
export async function beginAdminAccess(adapter: SignInAdapter = adminAdapter): Promise<void> {
  const session = eligible();
  if (!session) throw new AdminError("Server admin needs Aether in a browser, signed in through your homeserver's sign-in page.");
  let metadata: ValidatedAuthMetadata | null;
  try {
    metadata = await discoverOAuth(session.baseUrl);
    // Only the server you signed in with may say who is an admin.
    if (metadata?.issuer !== session.oauth.issuer) throw new AdminError("Your homeserver's sign-in server has changed. Sign out and in again first.");
    const issuerKey = await issuerKeyFor(metadata.issuer);
    const redirectUri = adapter.redirectUri(issuerKey);
    const clientId = await clientIdFor(metadata, redirectUri, adapter);
    const oauth = new OAuth2(metadata, { clientId }, undefined, { fetchFn: noRedirectFetch });
    const state = randomId(32);
    const url = await oauth.generateAuthorizationCodeGrantUrl(state, redirectUri, "fragment", undefined, ADMIN_SCOPE);
    const pending: Pending = {
      v: 1,
      state,
      issuer: metadata.issuer,
      redirectUri,
      issParameterRequired: sendsIssuer(metadata),
      createdAt: Date.now(),
      sessionId: session.id,
      userId: session.userId,
      baseUrl: session.baseUrl,
      clientId,
      codeVerifier: oauth.context.codeVerifier,
      tokenEndpoint: metadata.token_endpoint,
      revocationEndpoint: metadata.revocation_endpoint,
    };
    // This tab's only, and gone once answered. No token is ever in it.
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    await adapter.launch(url);
  } catch (err) {
    sessionStorage.removeItem(PENDING_KEY);
    if (err instanceof OAuthSetupError) throw new AdminError(err.message);
    throw err;
  }
}

function takePending(): Pending | null {
  try {
    const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null") as Pending | null;
    return pending?.v === 1 ? pending : null;
  } catch {
    return null;
  } finally {
    sessionStorage.removeItem(PENDING_KEY); // One use only, whatever happens next.
  }
}

/** Like captureOAuthCallback, for the answer to beginAdminAccess. Call once, before rendering. */
export function captureAdminCallback(): OAuthCallback | null {
  if (isNative || !new URLSearchParams(location.search).has("admin_callback")) return null;
  const callback = {
    url: `${location.origin}${location.pathname}${location.search}`,
    params: new URLSearchParams(location.hash.slice(1)),
  };
  history.replaceState(null, "", location.pathname);
  return callback;
}

// ---------------------------------------------------------------------------
// Having it

interface Tokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

type Grant = Pick<Pending, "issuer" | "clientId" | "tokenEndpoint" | "revocationEndpoint">;

/** Tell the issuer these are done with. Outlives the page, if it's going; nothing waits for it. */
function revoke(grant: Grant, tokens: Tokens) {
  for (const [hint, token] of [["refresh_token", tokens.refresh_token], ["access_token", tokens.access_token]] as const) {
    if (!token) continue;
    void noRedirectFetch(grant.revocationEndpoint, {
      method: "POST",
      keepalive: true,
      credentials: "omit",
      body: new URLSearchParams({ token, token_type_hint: hint, client_id: grant.clientId }),
    }).catch(() => {});
  }
}

export class AdminAccess {
  /** Null once it's over: nothing is sent, and nothing that comes in late is passed on. */
  #tokens: Tokens | null;
  #expiresAt = Infinity;
  #renewing: Promise<void> | null = null;
  #idle: ReturnType<typeof setTimeout> | undefined;
  readonly #over = new AbortController();
  readonly #grant: Grant;
  readonly #baseUrl: string;
  readonly #onOver: (why: string) => void;

  constructor(pending: Grant & { baseUrl: string }, tokens: Tokens, onOver: (why: string) => void) {
    this.#grant = pending;
    this.#baseUrl = pending.baseUrl;
    this.#onOver = onOver;
    this.#tokens = tokens;
    this.#take(tokens);
    this.#used();
  }

  #take(tokens: Tokens) {
    this.#tokens = tokens;
    this.#expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : Infinity;
  }

  #used() {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.#stop("Admin access ended after 15 minutes without use."), IDLE_MS);
  }

  /** Give it up. (Synapse may go on taking the token for up to two minutes: it remembers what it was told of it.) */
  end() {
    const tokens = this.#tokens;
    if (!tokens) return;
    this.#tokens = null;
    clearTimeout(this.#idle);
    this.#over.abort();
    revoke(this.#grant, tokens);
  }

  /** It ended by itself: say why. */
  #stop(why: string): AdminError {
    if (this.#tokens) {
      this.end();
      this.#onOver(why);
    }
    return new AdminError(why);
  }

  #live(): Tokens {
    if (!this.#tokens) throw new AdminError("Admin access has ended.");
    return this.#tokens;
  }

  /** A new token for an expired one: they last minutes. One renewal at a time, as each uses up the last. */
  #renew(): Promise<void> {
    return (this.#renewing ??= (async () => {
      const { refresh_token } = this.#live();
      if (!refresh_token) throw this.#stop("Admin access has expired.");
      const oauth = new OAuth2(metadataFor(this.#grant), { clientId: this.#grant.clientId }, undefined, { fetchFn: noRedirectFetch });
      let next: Tokens;
      try {
        next = await oauth.performRefreshTokenGrant(refresh_token);
      } catch (err) {
        const status = err instanceof OAuth2HTTPError ? (err.httpStatus ?? 0) : 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw this.#stop("Admin access has expired.");
        throw new AdminError("Couldn't reach the sign-in server to renew admin access. Try again.");
      }
      if (!this.#tokens) {
        revoke(this.#grant, next); // Closed meanwhile.
        this.#live();
      }
      this.#take({ ...next, refresh_token: next.refresh_token ?? refresh_token });
    })().finally(() => (this.#renewing = null)));
  }

  /** Read one of the admin pages. */
  async read<T>(page: AdminPage, query?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    this.#live();
    this.#used();
    if (this.#expiresAt - Date.now() < EXPIRY_MARGIN_MS) await this.#renew();
    let res = await this.#send(page, query, signal);
    if (res.status === 401) {
      await this.#renew();
      res = await this.#send(page, query, signal);
      if (res.status === 401) throw this.#stop("Your homeserver no longer accepts this admin access.");
    }
    if (res.status === 403) throw this.#stop("Your account isn't an admin of this homeserver.");
    if (res.status === 429) throw new AdminError("Too many requests. Wait a moment, then try again.");
    if (!res.ok) throw new AdminError(`Your homeserver answered with an error (${res.status}).`);
    let body: T;
    try {
      body = (await res.json()) as T;
    } catch {
      this.#live();
      throw new AdminError("Your homeserver's answer couldn't be read.");
    }
    this.#live();
    return body;
  }

  async #send(page: AdminPage, query?: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    const { access_token } = this.#live();
    let res: Response;
    try {
      res = await fetch(pageUrl(this.#baseUrl, page, query), {
        ...CAREFUL,
        headers: { Authorization: `Bearer ${access_token}` },
        signal: signal ? AbortSignal.any([signal, this.#over.signal]) : this.#over.signal,
      });
    } catch (err) {
      this.#live();
      if (signal?.aborted) throw err;
      throw new AdminError("Couldn't reach your homeserver's admin pages.");
    }
    this.#live();
    return res;
  }
}

// ---------------------------------------------------------------------------
// The one there is, if any

export type AdminState =
  | { kind: "none" }
  | { kind: "finishing"; sessionId: string }
  | { kind: "ready"; sessionId: string; access: AdminAccess }
  | { kind: "failed"; sessionId: string | null; message: string };

const NONE: AdminState = { kind: "none" };
let current: AdminState = NONE;
const listeners = new Set<() => void>();

function set(next: AdminState) {
  current = next;
  for (const l of [...listeners]) l();
}

export const adminState = () => current;
export function onAdminState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Close the view: admin access is given up, also if it's still on its way. */
export function endAdminAccess() {
  if (current.kind === "none") return;
  if (current.kind === "ready") current.access.end();
  set(NONE);
}

/** Only the session that asked for it may have it: with another, or none, it's given up. */
export function keepAdminFor(sessionId: string | null) {
  if (current.kind !== "none" && (!sessionId || current.sessionId !== sessionId)) endAdminAccess();
}

if (typeof window !== "undefined") window.addEventListener("pagehide", endAdminAccess);

const AGAIN = "Try again.";

/** Exchange the sign-in server's answer. Never throws: adminState says how it went. */
export async function finishAdminAccess(callback: OAuthCallback): Promise<void> {
  const pending = takePending();
  endAdminAccess();
  if (!pending) return set({ kind: "failed", sessionId: readSession()?.id ?? null, message: `Admin access wasn't asked for in this tab, or was already used. ${AGAIN}` });
  const { sessionId } = pending;
  const mine: AdminState = { kind: "finishing", sessionId };
  set(mine);
  /** Closed, signed out, or asked again meanwhile. */
  const dropped = () => current !== mine || readSession()?.id !== sessionId;

  let tokens: Tokens | null = null;
  try {
    if (dropped()) throw new Error("You've signed out since.");
    const code = codeFrom(callback, pending, AGAIN);
    const oauth = new OAuth2(metadataFor(pending), { clientId: pending.clientId, codeVerifier: pending.codeVerifier }, undefined, { fetchFn: noRedirectFetch });
    let granted;
    try {
      granted = await oauth.completeAuthorizationCodeGrant(code, pending.redirectUri);
    } catch (err) {
      if (err instanceof OAuth2HTTPError && err.error === "invalid_client") forgetClient(pending.issuer, pending.redirectUri);
      throw new Error(`Couldn't finish with the sign-in server. ${AGAIN}`);
    }
    tokens = granted;
    if (dropped()) throw new Error("You've signed out since.");
    if (granted.scope !== undefined && !granted.scope.split(" ").includes("urn:synapse:admin:*")) throw new Error("The sign-in server didn't give admin access.");
    // The browser may be signed in to the sign-in server as someone else.
    const who = await createClient({ baseUrl: pending.baseUrl, accessToken: granted.access_token, fetchFn: noRedirectFetch })
      .whoami()
      .catch(() => {
        throw new Error(`Couldn't check who admin access is for. ${AGAIN}`);
      });
    if (who.user_id !== pending.userId) throw new Error(`Admin access was approved as ${who.user_id}, but you're ${pending.userId} here.`);
    if (dropped()) throw new Error("You've signed out since.");
  } catch (err) {
    if (tokens) revoke(pending, tokens);
    if (current !== mine) return;
    return set({ kind: "failed", sessionId, message: err instanceof SignInRefused ? "Admin access wasn't approved. Only admins of your homeserver can have it." : (err as Error).message });
  }
  const access = new AdminAccess(pending, tokens, (message) => {
    if (current.kind === "ready" && current.access === access) set({ kind: "failed", sessionId, message });
  });
  set({ kind: "ready", sessionId, access });
}
