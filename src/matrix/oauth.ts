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
  type OAuthRegistrationRequest,
  type ValidatedAuthMetadata,
  MatrixError,
  type MatrixClient,
} from "matrix-js-sdk";
import { keepTokens, tokensSettled } from "./keptTokens";
import {
  clearSession,
  randomId,
  readSession,
  newCryptoKey,
  retireAndForget,
  saveSession,
  withSessionLock,
  type OAuthGrant,
  type Session,
} from "./storage";
import { isLoopbackHost, secureUrl } from "./urls";
import { APP_SCHEME, isNative } from "../native";
import { openUrl } from "@tauri-apps/plugin-opener";

const PENDING_KEY = "aether.oauth.pending";
const CLIENTS_KEY = "aether.oauth.clients";
/** Bump when the registration metadata changes, so cached client ids are re-registered. */
const REGISTRATION_VERSION = 1;
const PENDING_MAX_AGE_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
// The platform adapter: where the issuer sends the browser back to, how this
// app registers, and how the issuer's page is opened.

export interface SignInAdapter {
  redirectUri(issuerKey: string): string;
  registration(redirectUri: string): OAuthRegistrationRequest;
  launch(url: string): unknown;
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

/**
 * The desktop and mobile apps: the issuer opens in the system's browser, and
 * comes back to the app through its own address (see native.ts).
 */
export const nativeAdapter: SignInAdapter = {
  redirectUri: (issuerKey) => `${APP_SCHEME}:/?oauth_callback=${issuerKey}`,
  registration: (redirectUri) => ({
    client_name: "Aether",
    application_type: "native",
    // The scheme must be this site's name, reversed, with or without more after it.
    client_uri: "https://fantashley.com/",
    redirect_uris: [redirectUri],
    grant_types: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }),
  launch: (url) => openUrl(url),
};

// ---------------------------------------------------------------------------
// Discovery

/** No redirects for anything that carries a token or code: a redirect could take it elsewhere. */
export const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });

/**
 * Signing devices out may carry the account's password in its body, which a
 * redirect could take to another server: refuse to follow one there.
 */
export function keepPasswordsHome(send: typeof fetch): typeof fetch {
  return (input, init) => send(input, urlOf(input).pathname.endsWith("/delete_devices") ? { ...init, redirect: "error" } : init);
}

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
export function httpsAccountUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export async function issuerKeyFor(issuer: string): Promise<string> {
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

export function forgetClient(issuer: string, redirectUri: string) {
  const clients = readClients();
  delete clients[clientCacheKey(issuer, redirectUri)];
  localStorage.setItem(CLIENTS_KEY, JSON.stringify(clients));
}

export async function clientIdFor(m: ValidatedAuthMetadata, redirectUri: string, adapter: Pick<SignInAdapter, "registration">): Promise<string> {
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

/** What the issuer's answer to a request must match. */
export interface Awaited {
  state: string;
  issuer: string;
  redirectUri: string;
  issParameterRequired: boolean;
  createdAt: number;
}

interface Pending extends Awaited {
  v: 1;
  issuerKey: string;
  baseUrl: string;
  clientId: string;
  deviceId: string;
  codeVerifier: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  accountUrl?: string;
}

/** Whether this browser can hold an OAuth session safely (Web Locks coordinate refreshes between tabs). */
export function oauthSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.locks && !!crypto.subtle;
}

/** Whether the issuer says it names itself in its answers: then one that doesn't is refused. */
export function sendsIssuer(metadata: ValidatedAuthMetadata): boolean {
  return (
    (metadata as { authorization_response_iss_parameter_supported?: unknown }).authorization_response_iss_parameter_supported === true
  );
}

export async function beginOAuthSignIn(
  baseUrl: string,
  metadata: ValidatedAuthMetadata,
  adapter: SignInAdapter = isNative ? nativeAdapter : browserAdapter,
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
    accountUrl: httpsAccountUrl(metadata.account_management_uri),
    issParameterRequired: sendsIssuer(metadata),
    createdAt: Date.now(),
  };
  // One attempt at a time.
  pendingStore().setItem(PENDING_KEY, JSON.stringify(pending));
  try {
    await adapter.launch(url);
  } catch (err) {
    if (readPending()?.state === state) pendingStore().removeItem(PENDING_KEY);
    throw err;
  }
}

/**
 * Where a sign-in under way is kept. On the web, in its tab only: the issuer
 * redirects back to the same tab. The app may be closed by the system while
 * the browser is in front, and is then opened again by the answer.
 */
const pendingStore = () => (isNative ? localStorage : sessionStorage);

function readPending(): Pending | null {
  try {
    const pending = JSON.parse(pendingStore().getItem(PENDING_KEY) ?? "null") as Pending | null;
    return pending?.v === 1 ? pending : null;
  } catch {
    return null;
  }
}

/**
 * In the app: whether `url`, which anything may have opened, answers the
 * sign-in under way. The rest of the answer is checked in completeOAuthSignIn,
 * which ends the sign-in whatever it finds.
 */
export function answersSignIn(url: string): boolean {
  const pending = readPending();
  if (!pending || Date.now() - pending.createdAt > PENDING_MAX_AGE_MS || readSession()) return false;
  const hash = url.indexOf("#");
  // Apple's systems may hand over x:/ as x:///, which is the same: no host, and the path "/".
  if (hash < 0 || url.slice(0, hash).replace(/^([\w.+-]+:)\/\/\//, "$1/") !== pending.redirectUri) return false;
  const states = new URLSearchParams(url.slice(hash + 1)).getAll("state");
  return states.length === 1 && states[0] === pending.state;
}

/** In the app, which stays open during browser sign-in: signing in another way ends it. */
export function dropPendingSignIn() {
  if (isNative) pendingStore().removeItem(PENDING_KEY);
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
export function captureOAuthCallback(native = isNative): OAuthCallback | null {
  if (!new URLSearchParams(location.search).has("oauth_callback")) return null;
  const callback = {
    // The app is reloaded with what its own address was opened with.
    url: `${native ? `${APP_SCHEME}:` : location.origin}${location.pathname}${location.search}`,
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
export function metadataFor(g: Pick<OAuthGrant, "issuer" | "tokenEndpoint" | "revocationEndpoint">): ValidatedAuthMetadata {
  return {
    issuer: g.issuer,
    token_endpoint: g.tokenEndpoint,
    revocation_endpoint: g.revocationEndpoint,
    // Unused after sign-in (only starting a sign-in needs these), but the
    // SDK validates this metadata when we hand it over: fill them in validly.
    authorization_endpoint: g.issuer,
    registration_endpoint: g.issuer,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
    response_modes_supported: ["query", "fragment"],
    response_types_supported: ["code"],
  };
}

/** The person, or the sign-in server, said no. */
export class SignInRefused extends Error {}

/** The code in the issuer's answer, checked to answer this very request. */
export function codeFrom(callback: OAuthCallback, pending: Awaited, again = "Sign in again."): string {
  if (Date.now() - pending.createdAt > PENDING_MAX_AGE_MS) throw new Error(`This sign-in took too long and expired. ${again}`);
  if (callback.url !== pending.redirectUri) throw new Error(`This sign-in came back to the wrong address. ${again}`);

  const p = callback.params;
  for (const name of ["state", "code", "error", "error_description", "iss"]) {
    if (p.getAll(name).length > 1) throw new Error(`The sign-in response was malformed. ${again}`);
  }
  if (p.get("state") !== pending.state) throw new Error(`The sign-in response didn't match this sign-in. ${again}`);
  const iss = p.get("iss");
  if (iss !== null ? iss !== pending.issuer : pending.issParameterRequired) {
    throw new Error(`The sign-in response came from the wrong server. ${again}`);
  }
  if (p.has("code") && p.has("error")) throw new Error(`The sign-in response was malformed. ${again}`);
  const error = p.get("error");
  if (error) {
    if (error === "access_denied") throw new SignInRefused("Sign-in was canceled.");
    throw new SignInRefused(`The sign-in server refused: ${p.get("error_description") ?? error}`);
  }
  const code = p.get("code");
  if (!code) throw new Error(`The sign-in response was malformed. ${again}`);
  return code;
}

export async function completeOAuthSignIn(callback: OAuthCallback, native = isNative): Promise<Session> {
  const pending = readPending();
  // One use only, whatever happens next.
  pendingStore().removeItem(PENDING_KEY);
  if (!pending) throw new Error("This sign-in wasn't started in this tab, or has already been used. Sign in again.");
  const code = codeFrom(callback, pending);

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
    cryptoKey: newCryptoKey(),
    baseUrl: pending.baseUrl,
    userId: who.user_id,
    accessToken: tokens.access_token,
    deviceId: pending.deviceId,
    oauth: grantFrom(pending, tokens),
  };
  // Under the session lock, like every change to the saved session.
  const saved = await withSessionLock(() => {
    if (native && readSession()) return false;
    saveSession(session);
    return true;
  });
  if (!saved) {
    await oauth.revokeToken(tokens.access_token, "access_token").catch(() => {});
    throw new Error("You're already signed in to Aether.");
  }
  return session;
}

// ---------------------------------------------------------------------------
// Keeping tokens fresh. The SDK refreshes OAuth tokens itself (ahead of
// expiry, after M_UNKNOWN_TOKEN, for uploads too, with backoff and a retry
// limit), and sends the refresh to the token endpoint through the client's
// fetchFn. That request is where tabs must coordinate, because refresh
// tokens rotate: two tabs spending the same one would log one of them out.
// So `fetch` below lets everything through except:
//  - GET /auth_metadata on the homeserver, answered with the metadata saved
//    at sign-in, so the SDK refreshes and revokes only at the endpoints we
//    checked then;
//  - refresh grants to that token endpoint, which run under the session
//    lock against the saved session (see `refreshGrant`).

/**
 * Treat the saved access token as expired this long before it is: requests
 * then refresh first instead of sending it. Less than the SDK's own 60 s
 * window, so a client that knows the expiry refreshes rather than logging out.
 */
const EXPIRY_MARGIN_MS = 30_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** An OAuth error response: the SDK treats a 4xx one from the token endpoint as a logout. */
function refused(status = 400, error = "invalid_grant"): Response {
  return json(status, { error });
}

/**
 * A saved session's tokens as a token response for the SDK, which takes
 * these (refresh token included) as its own.
 */
function tokenResponse(stored: Session): Response {
  const g = stored.oauth!;
  return json(200, {
    token_type: "Bearer",
    access_token: stored.accessToken,
    refresh_token: g.refreshToken,
    expires_in: g.expiresAt ? Math.max(1, Math.floor((g.expiresAt - Date.now()) / 1000)) : undefined,
  });
}

function bearerOf(input: RequestInfo | URL, init: RequestInit): string | null {
  const header = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined)).get("Authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

/** The answer the homeserver gives an unknown token, so the SDK refreshes. */
function unknownToken(): Response {
  return json(401, { errcode: "M_UNKNOWN_TOKEN", error: "The access token has expired.", soft_logout: true });
}

function sameEndpoint(url: URL, endpoint: string): boolean {
  try {
    const e = new URL(endpoint);
    return url.origin === e.origin && url.pathname === e.pathname;
  } catch {
    return false;
  }
}

function urlOf(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : input.toString(), location.href);
}

/**
 * Stop everything a client has going out: syncing and other requests
 * (uploads included: Aether sends them with fetch, see media.ts uploadFile).
 */
export function haltClient(client: MatrixClient) {
  client.stopClient();
  client.http.abort();
}

/**
 * Attempts the SDK gets at one request: the first, and one retry after its
 * token is refreshed. Its own retries (FetchHttpApi.withTokenRefresh) have
 * no limit: refused again with a fresh token, a request would go round
 * refreshing for as long as the issuer kept issuing.
 */
const MAX_ATTEMPTS = 2;

type WithTokenRefresh = (request: (token?: string) => Promise<unknown>, inhibitLogoutEmit?: boolean, attempt?: number) => Promise<unknown>;

/**
 * Cap the SDK's retries of each request at MAX_ATTEMPTS. The SDK retries by
 * calling withTokenRefresh on itself with the next attempt number, so
 * wrapping it on this client's http object bounds each logical request,
 * whatever its transport, and nothing else. A token refused on the last
 * attempt ends the session there, before the SDK spends another grant.
 */
function limitRetries(client: MatrixClient, onExhausted: () => void) {
  const http = client.http as unknown as { withTokenRefresh?: WithTokenRefresh };
  const original = http.withTokenRefresh;
  if (typeof original !== "function") {
    // A newer SDK changed this: refuse to run unbounded (tests catch it).
    throw new Error("matrix-js-sdk no longer has FetchHttpApi.withTokenRefresh; update limitRetries.");
  }
  const exhausted = () => {
    onExhausted();
    // Not a MatrixError, so the SDK passes it on rather than refreshing.
    return new Error("The homeserver refused a freshly refreshed access token.");
  };
  http.withTokenRefresh = function (request, inhibitLogoutEmit, attempt = 1) {
    if (attempt > MAX_ATTEMPTS) return Promise.reject(exhausted());
    if (attempt < MAX_ATTEMPTS) return original.call(this, request, inhibitLogoutEmit, attempt);
    const last = async (token?: string) => {
      try {
        return await request(token);
      } catch (err) {
        if (err instanceof MatrixError && err.errcode === "M_UNKNOWN_TOKEN") throw exhausted();
        throw err;
      }
    };
    return original.call(this, last, inhibitLogoutEmit, attempt);
  };
}

export class OAuthTokens {
  private ended = false;
  /** The last token we gave the SDK. */
  private handedOut: string | null = null;
  private client: MatrixClient | null = null;
  private readonly id: string;
  private readonly grant: OAuthGrant;
  private readonly homeserver: URL;

  constructor(
    session: Session,
    private readonly onEnded: () => void,
  ) {
    if (!session.oauth) throw new Error("not an OAuth session");
    this.id = session.id;
    this.grant = session.oauth;
    this.homeserver = new URL(session.baseUrl);
  }

  /** The client using these tokens: bound its retries, and halt it when the session ends. */
  attach(client: MatrixClient) {
    this.client = client;
    limitRetries(client, () => this.end());
  }

  /** The session is over (refused, replaced, signed out): nothing more is sent with its tokens. */
  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.client) haltClient(this.client);
    this.onEnded();
  }

  /** The SDK client's fetchFn. */
  readonly fetch: typeof fetch = async (input, init = {}) => {
    if (this.ended) throw new TypeError("This session has ended.");
    const url = urlOf(input);
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (
      method === "GET" &&
      url.origin === this.homeserver.origin &&
      url.pathname.endsWith("/_matrix/client/v1/auth_metadata")
    ) {
      return json(200, metadataFor(this.grant));
    }
    if (method === "POST" && sameEndpoint(url, this.grant.tokenEndpoint)) {
      const body = new URLSearchParams(typeof init.body === "string" ? init.body : (init.body as URLSearchParams));
      if (body.get("grant_type") === "refresh_token") return this.refreshGrant(input, init, body.get("refresh_token"));
    }
    if (method === "POST" && (sameEndpoint(url, this.grant.tokenEndpoint) || sameEndpoint(url, this.grant.revocationEndpoint))) {
      return noRedirectFetch(input, init);
    }

    const bearer = url.origin === this.homeserver.origin ? bearerOf(input, init) : null;
    if (bearer && bearer !== this.handedOut && this.expiring(bearer)) {
      // Don't send a saved token we know has (nearly) expired: answer as the
      // homeserver would, and the SDK refreshes. Only for tokens the SDK
      // didn't get from a grant through us (one loaded after a reload, or
      // from another tab): those came with their expiry, so it refreshes
      // them ahead of time itself.
      return unknownToken();
    }
    return fetch(input, init);
  };

  /**
   * Whether `token` is the saved one, expires within the margin, and can be
   * refreshed (without a refresh token, it is used until the homeserver
   * refuses it).
   */
  private expiring(token: string): boolean {
    const stored = readSession();
    if (!stored || stored.id !== this.id || stored.accessToken !== token || !stored.oauth?.refreshToken) return false;
    const expiresAt = stored.oauth?.expiresAt;
    return expiresAt !== undefined && expiresAt - Date.now() < EXPIRY_MARGIN_MS;
  }

  /** Give the SDK these tokens, remembering which. */
  private handOut(stored: Session): Response {
    this.handedOut = stored.accessToken;
    return tokenResponse(stored);
  }

  /**
   * A refresh grant, held under the session lock from reading the saved
   * session to saving the new tokens, so no other tab (or sign-in, or
   * sign-out) can act on the session in between.
   */
  private refreshGrant(input: RequestInfo | URL, init: RequestInit, sent: string | null): Promise<Response> {
    return withSessionLock(async () => {
      const stored = readSession();
      if (!stored || stored.id !== this.id || !stored.oauth) {
        // Signed out, or replaced by another sign-in: never write this session back.
        this.end();
        return refused();
      }
      if (stored.oauth.refreshToken && stored.oauth.refreshToken !== sent) {
        // Another tab already spent the token we hold: use what it saved.
        return this.handOut(stored);
      }

      let res: Response;
      try {
        res = await noRedirectFetch(input, init);
      } catch (err) {
        throw err; // Network trouble: the SDK reports a failed refresh and tries again later.
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        // Transient: surface as a network failure, which the SDK doesn't treat as a logout.
        throw new TypeError(`The token endpoint answered ${res.status}.`);
      }
      if (!res.ok) {
        // Any other refusal is final, whatever shape its body has.
        let error = "invalid_grant";
        try {
          const body = await res.clone().json();
          if (typeof body?.error === "string") error = body.error;
        } catch {
          // Not JSON.
        }
        this.end();
        return refused(res.status >= 400 && res.status < 500 ? res.status : 400, error);
      }

      let tokens: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
      try {
        tokens = await res.clone().json();
      } catch {
        throw new TypeError("The token endpoint's answer wasn't JSON.");
      }
      if (typeof tokens.access_token !== "string") throw new TypeError("The token endpoint sent no access token.");
      const next: Session = {
        ...stored,
        accessToken: tokens.access_token,
        oauth: {
          ...stored.oauth,
          // Keep the old refresh token if the issuer didn't rotate it.
          refreshToken: typeof tokens.refresh_token === "string" ? tokens.refresh_token : stored.oauth.refreshToken,
          expiresAt: typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : undefined,
          // Later than the ones before, also if the clock was put back.
          refreshedAt: Math.max(Date.now(), (stored.oauth.refreshedAt ?? 0) + 1),
        },
      };
      const { refreshToken, expiresAt, refreshedAt } = next.oauth!;
      await keepTokens({ sessionId: next.id, accessToken: next.accessToken, refreshToken, expiresAt, refreshedAt: refreshedAt! });
      try {
        saveSession(next);
      } catch {
        // The old refresh token is spent and the new one can't be shared:
        // remove the stale record so no tab spends it again (leaving its
        // device marked retired), and end here.
        try {
          retireAndForget(stored.id);
        } catch {
          // Nothing more we can do.
        }
        await tokensSettled();
        this.end();
        return refused();
      }
      // Always answer with the tokens as saved, so the SDK keeps the old
      // refresh token when the issuer didn't rotate it.
      return this.handOut(next);
    });
  }
}

/**
 * Sign an OAuth session out: under the session lock, revoke its latest
 * tokens at the issuer (another tab may just have refreshed) and clear the
 * saved session, in one step. Revocation failures are ignored; the saved
 * session is cleared regardless, before this returns.
 */
export async function revokeOAuthSession(session: Session): Promise<void> {
  if (!session.oauth) return;
  await withSessionLock(async () => {
    try {
      const stored = readSession();
      const latest = stored && stored.id === session.id && stored.oauth ? stored : session;
      const grant = latest.oauth!;
      const oauth = new OAuth2(metadataFor(grant), { clientId: grant.clientId }, undefined, { fetchFn: noRedirectFetch });
      if (grant.refreshToken) await oauth.revokeToken(grant.refreshToken, "refresh_token").catch(() => {});
      await oauth.revokeToken(latest.accessToken, "access_token").catch(() => {});
    } catch {
      // Ignore: the session is cleared either way.
    } finally {
      clearSession(session.id);
      await tokensSettled();
    }
  });
}
