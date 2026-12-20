/**
 * Sign-in through the homeserver's OAuth 2.0 API (next-gen Matrix auth, as
 * used by Matrix Authentication Service): authorization code grant with PKCE,
 * dynamic client registration, refresh tokens shared safely between tabs.
 *
 * Flow: probe the homeserver's auth metadata → `beginOAuthSignIn` registers
 * (or reuses) a client and sends the browser to the issuer → the issuer
 * redirects back to the app's own URL with `?oauth_callback=<issuer key>`
 * and the result in the fragment → main.tsx calls `captureOAuthCallback`
 * before React renders, and `completeOAuthSignIn` exchanges the code.
 */
import {
  OAuth2,
  OAuth2Error,
  OAuth2HTTPError,
  OAuthGrantType,
  createClient,
  type MatrixClient,
  type OAuthRegistrationRequest,
  type ValidatedAuthMetadata,
} from "matrix-js-sdk";
import { randomId, readSession, saveSession, type OAuthGrant, type Session } from "./storage";
import { isLoopbackHost, secureUrl } from "./urls";

const PENDING_KEY = "aether.oauth.pending";
const CLIENTS_KEY = "aether.oauth.clients";
const LOCK_NAME = "aether.oauth.session";
/** Bump when the registration metadata changes, so cached client ids are re-registered. */
const REGISTRATION_VERSION = 1;
const PENDING_MAX_AGE_MS = 15 * 60_000;
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 60_000;

// ---------------------------------------------------------------------------
// The platform adapter: where the issuer sends the browser back to, how this
// app registers, and how the issuer's page is opened. A Tauri build will
// swap in its own (custom scheme or loopback listener).

export interface SignInAdapter {
  redirectUri(issuerKey: string): string;
  registration(redirectUri: string): OAuthRegistrationRequest;
  launch(url: string): void;
}

export const browserAdapter: SignInAdapter = {
  redirectUri: (issuerKey) => `${location.origin}/?oauth_callback=${issuerKey}`,
  registration(redirectUri): OAuthRegistrationRequest {
    const base: Omit<OAuthRegistrationRequest, "client_uri"> = {
      client_name: "Aether",
      redirect_uris: [redirectUri],
      grant_types: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    if (location.protocol === "http:" && isLoopbackHost(location.hostname)) {
      // Local development: web clients must use HTTPS, but native clients may
      // redirect to an http loopback address. client_uri must still be HTTPS.
      return { ...base, application_type: "native", client_uri: "https://github.com/fantashley/aether" };
    }
    return {
      ...base,
      application_type: "web",
      client_uri: `${location.origin}/`,
      logo_uri: `${location.origin}/aether.svg`,
    };
  },
  launch: (url) => location.assign(url),
};

// ---------------------------------------------------------------------------
// Discovery

/** No redirects for anything that carries a token or code: a redirect could take it elsewhere. */
export const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

export class OAuthSetupError extends Error {}

/**
 * The homeserver's OAuth metadata, checked for what Aether needs, or null if
 * the homeserver doesn't offer the OAuth API at all. Throws OAuthSetupError
 * when it offers it but the metadata can't be fetched or used.
 */
export async function discoverOAuth(baseUrl: string): Promise<ValidatedAuthMetadata | null> {
  let metadata: ValidatedAuthMetadata;
  try {
    metadata = await createClient({ baseUrl }).getAuthMetadata();
  } catch (err) {
    const e = err as { httpStatus?: number; errcode?: string; message?: string };
    if (e.httpStatus === 404 || e.errcode === "M_UNRECOGNIZED") return null;
    if (e.message === OAuth2Error.OpSupport) {
      throw new OAuthSetupError("The homeserver's browser sign-in settings are invalid.");
    }
    throw new OAuthSetupError(`Couldn't check the homeserver's browser sign-in settings (${e.message ?? "network error"}).`);
  }
  checkMetadata(metadata);
  return metadata;
}

function checkMetadata(m: ValidatedAuthMetadata) {
  try {
    const issuer = secureUrl(m.issuer, "sign-in server");
    if (issuer.search) throw new Error("The sign-in server's issuer has a query.");
    secureUrl(m.authorization_endpoint, "authorization endpoint", { allowQuery: true });
    secureUrl(m.token_endpoint, "token endpoint", { allowQuery: true });
    secureUrl(m.registration_endpoint, "registration endpoint", { allowQuery: true });
    secureUrl(m.revocation_endpoint, "revocation endpoint", { allowQuery: true });
  } catch (err) {
    throw new OAuthSetupError((err as Error).message);
  }
  const missing = [
    !m.code_challenge_methods_supported.includes("S256") && "PKCE (S256)",
    !m.response_types_supported.includes("code") && "the code response type",
    !m.response_modes_supported.includes("fragment") && "the fragment response mode",
    !m.grant_types_supported.includes(OAuthGrantType.AuthorizationCode) && "the authorization code grant",
    !m.grant_types_supported.includes(OAuthGrantType.RefreshToken) && "refresh tokens",
  ].filter(Boolean);
  if (missing.length) throw new OAuthSetupError(`The sign-in server doesn't support ${missing.join(", ")}.`);
}

/** The issuer's account page, only if it is HTTPS. */
function accountUrl(m: ValidatedAuthMetadata): string | undefined {
  const raw = m.account_management_uri;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

async function issuerKeyFor(issuer: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issuer));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Client registration cache: client id per issuer, redirect URI and registration version.

function clientCacheKey(issuer: string, redirectUri: string) {
  return `${REGISTRATION_VERSION} ${issuer} ${redirectUri}`;
}

function readClients(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(CLIENTS_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function forgetClient(issuer: string, redirectUri: string) {
  const clients = readClients();
  delete clients[clientCacheKey(issuer, redirectUri)];
  localStorage.setItem(CLIENTS_KEY, JSON.stringify(clients));
}

async function clientIdFor(m: ValidatedAuthMetadata, redirectUri: string, adapter: SignInAdapter): Promise<string> {
  const key = clientCacheKey(m.issuer, redirectUri);
  const cached = readClients()[key];
  if (typeof cached === "string" && cached) return cached;
  let clientId: string;
  try {
    clientId = await OAuth2.registerClient(m, adapter.registration(redirectUri));
  } catch (err) {
    throw new OAuthSetupError(
      (err as Error).message === OAuth2Error.DynamicRegistrationNotSupported
        ? "The sign-in server doesn't let new apps register."
        : "Couldn't register Aether with the sign-in server.",
    );
  }
  localStorage.setItem(CLIENTS_KEY, JSON.stringify({ ...readClients(), [key]: clientId }));
  return clientId;
}

// ---------------------------------------------------------------------------
// Starting and finishing a sign-in

interface Pending {
  v: 1;
  state: string;
  issuer: string;
  issuerKey: string;
  baseUrl: string;
  clientId: string;
  deviceId: string;
  codeVerifier: string;
  redirectUri: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  accountUrl?: string;
  issParameterRequired: boolean;
  createdAt: number;
}

/** Whether this browser can hold an OAuth session safely (Web Locks coordinate refreshes between tabs). */
export function oauthSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.locks && !!crypto.subtle;
}

export async function beginOAuthSignIn(
  baseUrl: string,
  metadata: ValidatedAuthMetadata,
  adapter: SignInAdapter = browserAdapter,
): Promise<void> {
  if (!oauthSupported()) throw new OAuthSetupError("This browser is too old for browser sign-in.");
  const issuerKey = await issuerKeyFor(metadata.issuer);
  const redirectUri = adapter.redirectUri(issuerKey);
  const clientId = await clientIdFor(metadata, redirectUri, adapter);
  const oauth = new OAuth2(metadata, { clientId }, undefined, { fetchFn: noRedirectFetch });
  const state = randomId(32);
  const url = await oauth.generateAuthorizationCodeGrantUrl(state, redirectUri, "fragment");
  const pending: Pending = {
    v: 1,
    state,
    issuer: metadata.issuer,
    issuerKey,
    baseUrl,
    clientId,
    deviceId: oauth.context.deviceId,
    codeVerifier: oauth.context.codeVerifier,
    redirectUri,
    tokenEndpoint: metadata.token_endpoint,
    revocationEndpoint: metadata.revocation_endpoint,
    accountUrl: accountUrl(metadata),
    issParameterRequired:
      (metadata as { authorization_response_iss_parameter_supported?: unknown })
        .authorization_response_iss_parameter_supported === true,
    createdAt: Date.now(),
  };
  // One attempt at a time, in this tab only: the issuer redirects back to the same tab.
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  adapter.launch(url);
}

export interface OAuthCallback {
  /** The URL the issuer redirected to, without its fragment. */
  url: string;
  params: URLSearchParams;
}

/**
 * If this page load is the issuer redirecting back, take the result out of
 * the URL (so the code never stays in the address bar or history) and return it.
 * Call once, before rendering.
 */
export function captureOAuthCallback(): OAuthCallback | null {
  if (!new URLSearchParams(location.search).has("oauth_callback")) return null;
  const callback = {
    url: `${location.origin}${location.pathname}${location.search}`,
    params: new URLSearchParams(location.hash.slice(1)),
  };
  history.replaceState(null, "", location.pathname);
  return callback;
}

function grantFrom(p: Pending, tokens: { refresh_token?: string; expires_in?: number }): OAuthGrant {
  return {
    issuer: p.issuer,
    clientId: p.clientId,
    refreshToken: tokens.refresh_token,
    expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
    tokenEndpoint: p.tokenEndpoint,
    revocationEndpoint: p.revocationEndpoint,
    accountUrl: p.accountUrl,
  };
}

/** Just enough metadata for OAuth2's token and revocation requests. */
function metadataFor(g: Pick<OAuthGrant, "issuer" | "tokenEndpoint" | "revocationEndpoint">): ValidatedAuthMetadata {
  return {
    issuer: g.issuer,
    token_endpoint: g.tokenEndpoint,
    revocation_endpoint: g.revocationEndpoint,
    // Unused after sign-in (only the authorization URL needs these).
    authorization_endpoint: "",
    registration_endpoint: "",
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
    response_modes_supported: ["fragment"],
    response_types_supported: ["code"],
  };
}

export async function completeOAuthSignIn(callback: OAuthCallback): Promise<Session> {
  const raw = sessionStorage.getItem(PENDING_KEY);
  // One use only, whatever happens next.
  sessionStorage.removeItem(PENDING_KEY);
  let pending: Pending | null = null;
  try {
    pending = raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    pending = null;
  }
  if (!pending || pending.v !== 1) throw new Error("This sign-in wasn't started in this tab, or has already been used. Sign in again.");
  if (Date.now() - pending.createdAt > PENDING_MAX_AGE_MS) throw new Error("This sign-in took too long and expired. Sign in again.");
  if (callback.url !== pending.redirectUri) throw new Error("This sign-in came back to the wrong address. Sign in again.");

  const p = callback.params;
  for (const name of ["state", "code", "error", "error_description", "iss"]) {
    if (p.getAll(name).length > 1) throw new Error("The sign-in response was malformed. Sign in again.");
  }
  if (p.get("state") !== pending.state) throw new Error("The sign-in response didn't match this sign-in. Sign in again.");
  const iss = p.get("iss");
  if (iss !== null ? iss !== pending.issuer : pending.issParameterRequired) {
    throw new Error("The sign-in response came from the wrong server. Sign in again.");
  }
  if (p.has("code") && p.has("error")) throw new Error("The sign-in response was malformed. Sign in again.");
  const error = p.get("error");
  if (error) {
    if (error === "access_denied") throw new Error("Sign-in was cancelled.");
    throw new Error(`The sign-in server refused: ${p.get("error_description") ?? error}`);
  }
  const code = p.get("code");
  if (!code) throw new Error("The sign-in response was malformed. Sign in again.");

  const oauth = new OAuth2(
    metadataFor(pending),
    { clientId: pending.clientId, deviceId: pending.deviceId, codeVerifier: pending.codeVerifier },
    undefined,
    { fetchFn: noRedirectFetch },
  );
  let tokens;
  try {
    tokens = await oauth.completeAuthorizationCodeGrant(code, pending.redirectUri);
  } catch (err) {
    if (err instanceof OAuth2HTTPError && err.error === "invalid_client") forgetClient(pending.issuer, pending.redirectUri);
    throw new Error("Couldn't finish signing in with the sign-in server. Try again.");
  }

  // Confirm who and which device the token is for, on the homeserver we resolved.
  const who = await createClient({ baseUrl: pending.baseUrl, accessToken: tokens.access_token }).whoami();
  if (who.device_id !== pending.deviceId) {
    await oauth.revokeToken(tokens.access_token, "access_token").catch(() => {});
    throw new Error("The homeserver signed in a different device than requested. Sign in again.");
  }

  const session: Session = {
    id: randomId(),
    baseUrl: pending.baseUrl,
    userId: who.user_id,
    accessToken: tokens.access_token,
    deviceId: pending.deviceId,
    oauth: grantFrom(pending, tokens),
  };
  saveSession(session);
  return session;
}

// ---------------------------------------------------------------------------
// Keeping tokens fresh. The SDK's own refresh only reacts to a 401, per
// client, with no hook to coordinate tabs, and refresh tokens rotate: two
// tabs spending the same one would log one of them out. So the SDK gets no
// refresh token; every authenticated homeserver request goes through
// `fetch` below, and refreshes happen under one origin-wide Web Lock, after
// re-reading the saved session in case another tab refreshed first.

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  return navigator.locks.request(LOCK_NAME, { mode: "exclusive" }, fn) as Promise<T>;
}

function replayable(body: RequestInit["body"]): boolean {
  return !(typeof ReadableStream !== "undefined" && body instanceof ReadableStream);
}

async function isUnknownToken(res: Response): Promise<boolean> {
  try {
    const body = await res.clone().json();
    return body?.errcode === "M_UNKNOWN_TOKEN";
  } catch {
    return false;
  }
}

export class OAuthTokens {
  private session: Session;
  private inflight?: Promise<string | null>;
  private client?: MatrixClient;
  private ended = false;
  private readonly origin: string;

  constructor(
    session: Session,
    private readonly onEnded: () => void,
  ) {
    if (!session.oauth) throw new Error("not an OAuth session");
    this.session = session;
    this.origin = new URL(session.baseUrl).origin;
  }

  attach(client: MatrixClient) {
    this.client = client;
  }

  get accessToken() {
    return this.session.accessToken;
  }

  /** Use tokens another tab saved for this same session. */
  adopt(stored: Session) {
    if (stored.id !== this.session.id) return;
    this.session = stored;
    this.client?.setAccessToken(stored.accessToken);
  }

  private end() {
    if (this.ended) return;
    this.ended = true;
    this.onEnded();
  }

  /** The SDK's fetchFn, also used for media. */
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
    const headers = new Headers(init.headers);
    if (url.origin !== this.origin || !headers.get("Authorization")?.startsWith("Bearer ")) return fetch(input, init);

    const expiresAt = this.session.oauth?.expiresAt;
    if (expiresAt && Date.now() > expiresAt - REFRESH_MARGIN_MS) {
      // Best effort: if it fails, the request goes out anyway and the server decides.
      await this.refresh(this.session.accessToken).catch(() => null);
    }
    const send = (token: string) => {
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    };
    const token = this.session.accessToken;
    const res = await send(token);
    if (res.status !== 401 || !replayable(init.body) || !(await isUnknownToken(res))) return res;

    let fresh: string | null;
    try {
      fresh = await this.refresh(token);
    } catch {
      // The refresh itself couldn't reach the issuer: report a network failure
      // so the SDK retries later, rather than the 401, which it treats as a logout.
      throw new TypeError("Couldn't refresh the access token");
    }
    // null: the session is over; hand the SDK the 401 so it signs out.
    return fresh ? send(fresh) : res;
  };

  /** A fresh access token after `stale` was rejected or is expiring, or null if the session has ended. */
  refresh(stale: string): Promise<string | null> {
    if (this.session.accessToken !== stale) return Promise.resolve(this.session.accessToken);
    this.inflight ??= this.refreshLocked(stale).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private refreshLocked(stale: string): Promise<string | null> {
    return withLock(async () => {
      const stored = readSession();
      if (!stored || stored.id !== this.session.id || !stored.oauth) {
        this.end();
        return null;
      }
      if (stored.accessToken !== stale) {
        // Another tab already refreshed.
        this.adopt(stored);
        return stored.accessToken;
      }
      const grant = stored.oauth;
      if (!grant.refreshToken) {
        this.end();
        return null;
      }
      const oauth = new OAuth2(metadataFor(grant), { clientId: grant.clientId, deviceId: stored.deviceId }, undefined, {
        fetchFn: noRedirectFetch,
      });
      let tokens;
      try {
        tokens = await oauth.performRefreshTokenGrant(grant.refreshToken);
      } catch (err) {
        // A 4xx from the token endpoint means the grant is gone (spec: treat as logout).
        const status = err instanceof OAuth2HTTPError ? (err.httpStatus ?? 0) : 0;
        if (status >= 400 && status < 500) {
          this.end();
          return null;
        }
        throw err;
      }
      const next: Session = {
        ...stored,
        accessToken: tokens.access_token,
        oauth: {
          ...grant,
          // Keep the old refresh token if the issuer didn't rotate it.
          refreshToken: tokens.refresh_token ?? grant.refreshToken,
          expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined,
        },
      };
      // Saved before the lock is released, so no other tab can spend the old refresh token.
      saveSession(next);
      this.adopt(next);
      return next.accessToken;
    });
  }
}

/**
 * Revoke an OAuth session's tokens at the issuer. Takes the refresh lock and
 * re-reads the saved session, so it revokes the latest tokens even if
 * another tab just refreshed. Never throws: sign-out goes ahead regardless.
 */
export async function revokeOAuthSession(session: Session): Promise<void> {
  if (!session.oauth) return;
  const revoke = async () => {
    const stored = readSession();
    const latest = stored && stored.id === session.id && stored.oauth ? stored : session;
    const grant = latest.oauth!;
    const oauth = new OAuth2(metadataFor(grant), { clientId: grant.clientId }, undefined, { fetchFn: noRedirectFetch });
    if (grant.refreshToken) await oauth.revokeToken(grant.refreshToken, "refresh_token").catch(() => {});
    await oauth.revokeToken(latest.accessToken, "access_token").catch(() => {});
  };
  try {
    await (oauthSupported() ? withLock(revoke) : revoke());
  } catch {
    // Ignore: the local session is cleared either way.
  }
}
