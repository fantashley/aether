import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixClient, OAuth2, createClient, type ValidatedAuthMetadata } from "matrix-js-sdk";
import {
  OAuthTokens,
  beginOAuthSignIn,
  browserAdapter,
  captureOAuthCallback,
  completeOAuthSignIn,
  discoverOAuth,
  revokeOAuthSession,
  type SignInAdapter,
} from "./oauth";
import { readSession, saveSession, withSessionLock, type Session } from "./storage";
import { disposeMedia, downloadMxc, uploadFile } from "./media";
import { installLocks } from "../test/locks";

const metadata: ValidatedAuthMetadata = {
  issuer: "https://auth.example.org/",
  authorization_endpoint: "https://auth.example.org/authorize",
  token_endpoint: "https://auth.example.org/oauth2/token",
  registration_endpoint: "https://auth.example.org/oauth2/registration",
  revocation_endpoint: "https://auth.example.org/oauth2/revoke",
  account_management_uri: "https://auth.example.org/account/",
  code_challenge_methods_supported: ["S256"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  response_modes_supported: ["query", "fragment"],
  response_types_supported: ["code"],
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  installLocks();
  history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("discoverOAuth", () => {
  it("returns null when the homeserver has no OAuth API", async () => {
    vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockRejectedValue(
      Object.assign(new Error("not found"), { httpStatus: 404, errcode: "M_UNRECOGNIZED" }),
    );
    await expect(discoverOAuth("https://hs.example.org")).resolves.toBeNull();
  });

  it("accepts metadata that meets Aether's requirements", async () => {
    vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockResolvedValue(metadata);
    await expect(discoverOAuth("https://hs.example.org")).resolves.toEqual(metadata);
  });

  it.each([
    ["an http issuer", { issuer: "http://auth.example.org/" }, /HTTPS/],
    ["an http token endpoint", { token_endpoint: "http://auth.example.org/token" }, /HTTPS/],
    ["no S256", { code_challenge_methods_supported: ["plain"] }, /PKCE/],
    ["no fragment mode", { response_modes_supported: ["query"] }, /fragment/],
    ["no refresh tokens", { grant_types_supported: ["authorization_code"] }, /refresh/],
  ])("rejects %s", async (_what, patch, message) => {
    vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockResolvedValue({ ...metadata, ...patch });
    await expect(discoverOAuth("https://hs.example.org")).rejects.toThrow(message);
  });
});

describe("browserAdapter.registration", () => {
  it("registers a native client with a loopback redirect in local development", () => {
    // jsdom runs at http://localhost:3000.
    const reg = browserAdapter.registration("http://localhost:3000/?oauth_callback=abc");
    expect(reg.application_type).toBe("native");
    expect(reg.client_uri).toMatch(/^https:\/\//);
    expect(reg.redirect_uris).toEqual(["http://localhost:3000/?oauth_callback=abc"]);
  });
});

/** Start a sign-in with registration and navigation stubbed; return the authorization URL it opened. */
async function begin(): Promise<URL> {
  vi.spyOn(OAuth2, "registerClient").mockResolvedValue("client-1");
  let opened = "";
  const adapter: SignInAdapter = { ...browserAdapter, launch: (url) => (opened = url) };
  await beginOAuthSignIn("https://hs.example.org", metadata, adapter);
  return new URL(opened);
}

/** The callback as captured after the issuer redirects back. */
function callbackFor(auth: URL, fragment: Record<string, string>) {
  return { url: auth.searchParams.get("redirect_uri")!, params: new URLSearchParams(fragment) };
}

describe("beginOAuthSignIn", () => {
  it("sends the browser to the issuer with PKCE, state and the Matrix scopes", async () => {
    const auth = await begin();
    expect(auth.origin + auth.pathname).toBe(metadata.authorization_endpoint);
    expect(auth.searchParams.get("client_id")).toBe("client-1");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(auth.searchParams.get("response_mode")).toBe("fragment");
    expect(auth.searchParams.get("state")!.length).toBeGreaterThanOrEqual(40);
    expect(auth.searchParams.get("scope")).toMatch(/urn:matrix:client:api:\*/);
    expect(auth.searchParams.get("redirect_uri")).toMatch(/^http:\/\/localhost:3000\/\?oauth_callback=[0-9a-f]{16}$/);
  });

  it("reuses the registered client for the same issuer", async () => {
    await begin();
    await begin();
    expect(OAuth2.registerClient).toHaveBeenCalledOnce();
  });

  it("isn't left waiting when the browser doesn't open", async () => {
    vi.spyOn(OAuth2, "registerClient").mockResolvedValue("client-1");
    const adapter: SignInAdapter = { ...browserAdapter, launch: async () => Promise.reject(new Error("no browser")) };
    await expect(beginOAuthSignIn("https://hs.example.org", metadata, adapter)).rejects.toThrow("no browser");
    expect(sessionStorage.getItem("aether.oauth.pending")).toBeNull();
  });
});

describe("captureOAuthCallback", () => {
  it("ignores ordinary page loads", () => {
    expect(captureOAuthCallback()).toBeNull();
  });

  it("takes the result and scrubs it from the address bar", () => {
    history.replaceState(null, "", "/?oauth_callback=abc#code=c1&state=s1");
    const cb = captureOAuthCallback()!;
    expect(cb.url).toBe("http://localhost:3000/?oauth_callback=abc");
    expect(cb.params.get("code")).toBe("c1");
    expect(location.href).toBe("http://localhost:3000/");
  });
});

describe("completeOAuthSignIn", () => {
  function stubExchange(deviceId?: string) {
    // Read now: completing the sign-in consumes the pending record.
    const device = deviceId ?? pendingDeviceId();
    const exchange = vi.spyOn(OAuth2.prototype, "completeAuthorizationCodeGrant").mockResolvedValue({
      token_type: "Bearer",
      access_token: "at-1",
      refresh_token: "rt-1",
      expires_in: 300,
    });
    vi.spyOn(MatrixClient.prototype, "whoami").mockImplementation(async function (this: MatrixClient) {
      return { user_id: "@alice:example.org", device_id: device };
    });
    return exchange;
  }
  const pendingDeviceId = () => JSON.parse(sessionStorage.getItem("aether.oauth.pending")!).deviceId;

  it("in the app, doesn't take the place of a sign-in made meanwhile", async () => {
    const auth = await begin();
    stubExchange();
    const revoke = vi.spyOn(OAuth2.prototype, "revokeToken").mockResolvedValue(undefined as never);
    const other = { id: "other", baseUrl: "https://hs.example.org", userId: "@bob:example.org", accessToken: "t", deviceId: "D" } as Parameters<typeof saveSession>[0];
    saveSession(other);
    await expect(completeOAuthSignIn(callbackFor(auth, { code: "c1", state: auth.searchParams.get("state")! }), true)).rejects.toThrow("already signed in");
    expect(readSession()?.id).toBe("other");
    expect(revoke).toHaveBeenCalledWith("at-1", "access_token");
  });

  it("exchanges the code and saves an OAuth session", async () => {
    const auth = await begin();
    const exchange = stubExchange();
    const session = await completeOAuthSignIn(callbackFor(auth, { code: "c1", state: auth.searchParams.get("state")! }));
    expect(exchange).toHaveBeenCalledWith("c1", auth.searchParams.get("redirect_uri"));
    expect(session).toMatchObject({
      baseUrl: "https://hs.example.org",
      userId: "@alice:example.org",
      accessToken: "at-1",
      oauth: { issuer: metadata.issuer, clientId: "client-1", refreshToken: "rt-1", accountUrl: metadata.account_management_uri },
    });
    expect(readSession()).toEqual(session);
  });

  it("can only be completed once", async () => {
    const auth = await begin();
    stubExchange();
    const cb = callbackFor(auth, { code: "c1", state: auth.searchParams.get("state")! });
    await completeOAuthSignIn(cb);
    await expect(completeOAuthSignIn(cb)).rejects.toThrow(/already been used/);
  });

  it.each([
    ["a different state", (s: string) => ({ code: "c1", state: s + "x" }), /didn't match/],
    ["a different issuer", (s: string) => ({ code: "c1", state: s, iss: "https://evil.example.org/" }), /wrong server/],
    ["both a code and an error", (s: string) => ({ code: "c1", error: "x", state: s }), /malformed/],
    ["a canceled sign-in", (s: string) => ({ error: "access_denied", state: s }), /canceled/],
    ["no code", (s: string) => ({ state: s }), /malformed/],
  ])("rejects %s without exchanging the code", async (_what, fragment, message) => {
    const auth = await begin();
    const exchange = stubExchange();
    await expect(completeOAuthSignIn(callbackFor(auth, fragment(auth.searchParams.get("state")!)))).rejects.toThrow(message);
    expect(exchange).not.toHaveBeenCalled();
    expect(readSession()).toBeNull();
  });

  it("rejects duplicated parameters", async () => {
    const auth = await begin();
    const exchange = stubExchange();
    const state = auth.searchParams.get("state")!;
    const params = new URLSearchParams([["code", "c1"], ["code", "c2"], ["state", state]]);
    await expect(completeOAuthSignIn({ url: auth.searchParams.get("redirect_uri")!, params })).rejects.toThrow(/malformed/);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("rejects a callback to a different redirect URI", async () => {
    const auth = await begin();
    stubExchange();
    const params = new URLSearchParams({ code: "c1", state: auth.searchParams.get("state")! });
    await expect(completeOAuthSignIn({ url: "http://localhost:3000/?oauth_callback=0000", params })).rejects.toThrow(
      /wrong address/,
    );
  });

  it("rejects an expired attempt", async () => {
    const auth = await begin();
    stubExchange();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    await expect(
      completeOAuthSignIn(callbackFor(auth, { code: "c1", state: auth.searchParams.get("state")! })),
    ).rejects.toThrow(/expired/);
  });

  it("rejects a token for a different device", async () => {
    const auth = await begin();
    stubExchange("OTHERDEVICE");
    vi.spyOn(OAuth2.prototype, "revokeToken").mockResolvedValue();
    await expect(
      completeOAuthSignIn(callbackFor(auth, { code: "c1", state: auth.searchParams.get("state")! })),
    ).rejects.toThrow(/different device/);
    expect(readSession()).toBeNull();
  });
});

// ---------------------------------------------------------------------------

function oauthSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    baseUrl: "https://hs.example.org",
    userId: "@alice:example.org",
    accessToken: "at-1",
    deviceId: "DEV",
    oauth: {
      issuer: metadata.issuer,
      clientId: "client-1",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 3_600_000,
      tokenEndpoint: metadata.token_endpoint,
      revocationEndpoint: metadata.revocation_endpoint,
    },
    ...overrides,
  };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// The tokens below go through a real MatrixClient, which refreshes them itself
// and sends its refresh grant through OAuthTokens.fetch, as in the app.

interface Server {
  /** Access tokens the homeserver accepts. */
  valid: Set<string>;
  /** Answers refresh grants; gets the refresh token sent. */
  grant: (refreshToken: string | null) => Response | Promise<Response>;
  grants: (string | null)[];
  /** The access token on each request that reached the homeserver. */
  sent: string[];
  /** Called as each homeserver request arrives (to simulate slow responses). */
  onRequest?: () => void;
  /** Refuse every upload as M_UNKNOWN_TOKEN, whatever the token. */
  refuseUploads?: boolean;
}

function startServer(overrides: Partial<Server> = {}): Server {
  const server: Server = { valid: new Set(), grant: () => json(500, {}), grants: [], sent: [], ...overrides };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(input.toString());
      if (url.href === metadata.token_endpoint) {
        const sent = new URLSearchParams(init.body as string | URLSearchParams).get("refresh_token");
        server.grants.push(sent);
        return server.grant(sent);
      }
      const token = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
      server.sent.push(token);
      server.onRequest?.();
      const isUpload = url.pathname === "/_matrix/media/v3/upload";
      if (isUpload && server.refuseUploads) {
        // Slowly, so other requests complete in between.
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!server.valid.has(token) || (isUpload && server.refuseUploads)) {
        return json(401, { errcode: "M_UNKNOWN_TOKEN", error: "Unknown token" });
      }
      if (isUpload) return json(200, { content_uri: "mxc://example.org/up" });
      if (url.pathname === "/_matrix/client/v3/account/whoami") {
        return json(200, { user_id: "@alice:example.org", device_id: "DEV" });
      }
      if (url.pathname.startsWith("/_matrix/client/v1/media/download/")) {
        return new Response("file bytes", { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      }
      return json(404, { errcode: "M_UNRECOGNIZED" });
    }),
  );
  return server;
}

function grantOf(access: string, refresh?: string, expiresIn?: number) {
  return () => json(200, { token_type: "Bearer", access_token: access, refresh_token: refresh, expires_in: expiresIn });
}

/** A client for the saved session, as session.ts's startClient builds it (without syncing). */
function clientFor(session: Session = oauthSession()) {
  const ended = vi.fn();
  const tokens = new OAuthTokens(session, ended);
  const client = createClient({
    baseUrl: session.baseUrl,
    accessToken: session.accessToken,
    userId: session.userId,
    deviceId: session.deviceId,
    oauthClientId: session.oauth!.clientId,
    refreshToken: session.oauth!.refreshToken,
    onTokenRefresh: () => {},
    fetchFn: tokens.fetch,
  });
  tokens.attach(client);
  return { client, tokens, ended };
}

describe("OAuthTokens", () => {
  it("refreshes after M_UNKNOWN_TOKEN, saves the rotated tokens and retries", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const { client, ended } = clientFor();
    await expect(client.whoami()).resolves.toMatchObject({ user_id: "@alice:example.org" });
    expect(server.grants).toEqual(["rt-1"]);
    expect(readSession()).toMatchObject({ accessToken: "at-2", oauth: { refreshToken: "rt-2" } });
    expect(client.getAccessToken()).toBe("at-2");
    expect(ended).not.toHaveBeenCalled();
  });

  it("refreshes uploads too, before anything is sent with a stale token", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const { client } = clientFor();
    await expect(uploadFile(client, new File(["hi"], "a.txt", { type: "text/plain" }))).resolves.toBe("mxc://example.org/up");
    expect(server.sent).toEqual(["at-1", "at-2"]);
    expect(server.grants).toEqual(["rt-1"]);
  });

  it("refreshes a restored, expiring token before the first upload sends it", async () => {
    saveSession(oauthSession({ oauth: { ...oauthSession().oauth!, expiresAt: Date.now() + 5_000 } }));
    const server = startServer({ valid: new Set(["at-1", "at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const { client } = clientFor(readSession()!);
    await uploadFile(client, new File(["hi"], "a.txt", { type: "text/plain" }));
    expect(server.sent).toEqual(["at-2"]);
  });

  it("bounds an upload's retries when the homeserver keeps refusing, while other requests succeed", async () => {
    saveSession(oauthSession());
    let n = 1;
    // Every token works except on uploads; the issuer rotates and gives no expiry.
    const server = startServer({ grant: () => grantOf(`at-${++n}`, `rt-${n}`)(), refuseUploads: true });
    server.valid = { has: () => true } as unknown as Set<string>;
    const { client, ended } = clientFor();
    let succeeded = 0;
    const others = setInterval(() => void client.whoami().then(() => succeeded++, () => {}), 20);
    try {
      await expect(uploadFile(client, new File(["hi"], "a.txt"))).rejects.toThrow();
    } finally {
      clearInterval(others);
    }
    expect(server.grants).toEqual(["rt-1"]);
    expect(ended).toHaveBeenCalledOnce();
    expect(succeeded).toBeGreaterThan(3);
  }, 15_000);

  it("spends a refresh token once when requests fail together", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const { client } = clientFor();
    await Promise.all([client.whoami(), client.whoami(), client.whoami()]);
    expect(server.grants).toEqual(["rt-1"]);
  });

  it("uses tokens another tab already refreshed instead of spending its own", async () => {
    // Another tab has rotated the tokens since this one loaded.
    saveSession(oauthSession({ accessToken: "at-2", oauth: { ...oauthSession().oauth!, refreshToken: "rt-2" } }));
    const server = startServer({ valid: new Set(["at-2"]) });
    const { client } = clientFor(oauthSession());
    await expect(client.whoami()).resolves.toBeTruthy();
    expect(server.grants).toEqual([]);
    expect(client.getAccessToken()).toBe("at-2");
  });

  it("stops when the homeserver rejects the token it was just given, however the issuer rotates", async () => {
    saveSession(oauthSession());
    let n = 1;
    const server = startServer({ grant: () => grantOf(`at-${++n}`, `rt-${n}`)() });
    const { client, ended } = clientFor();
    await expect(client.whoami()).rejects.toThrow();
    // One real grant; the SDK's retry is refused locally instead of spending another.
    expect(server.grants).toEqual(["rt-1"]);
    expect(ended).toHaveBeenCalledOnce();
  }, 15_000);

  it("ends the session when the issuer refuses, whatever the body", async () => {
    saveSession(oauthSession());
    startServer({ grant: () => new Response("<html>nope</html>", { status: 401, headers: { "Content-Type": "text/html" } }) });
    const { client, ended } = clientFor();
    await expect(client.whoami()).rejects.toThrow();
    expect(ended).toHaveBeenCalled();
  });

  it.each([429, 503])("treats a %i from the issuer as transient, keeping the session", async (status) => {
    saveSession(oauthSession());
    startServer({ grant: () => json(status, { error: "slow_down" }) });
    const { client, ended } = clientFor();
    await expect(client.whoami()).rejects.toThrow();
    expect(ended).not.toHaveBeenCalled();
    expect(readSession()?.oauth?.refreshToken).toBe("rt-1");
  });

  it("ends without spending the token if another tab signed in as someone else", async () => {
    saveSession(oauthSession({ id: "other" }));
    const server = startServer();
    const { client, ended } = clientFor(oauthSession());
    await expect(client.whoami()).rejects.toThrow();
    expect(server.grants).toEqual([]);
    expect(ended).toHaveBeenCalled();
    expect(readSession()?.id).toBe("other");
  });

  it.each([
    ["a sign-in as someone else", () => saveSession(oauthSession({ id: "newer" })), "newer"],
    ["a sign-out", () => localStorage.removeItem("aether.session"), null],
  ])("never overwrites %s made while a refresh was in flight", async (_what, change, expected) => {
    saveSession(oauthSession());
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    startServer({
      valid: new Set(["at-2"]),
      grant: async () => {
        await pending;
        return grantOf("at-2", "rt-2", 300)();
      },
    });
    const { client } = clientFor();
    const request = client.whoami();
    // Another tab changes the session; it has to wait for the lock.
    await new Promise((r) => setTimeout(r, 10));
    const other = withSessionLock(change);
    release();
    await request;
    await other;
    expect(readSession()?.id ?? null).toBe(expected);
  });

  it("ends the session safely if the rotated tokens can't be saved", async () => {
    saveSession(oauthSession());
    startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const { client, ended } = clientFor();
    await expect(client.whoami()).rejects.toThrow();
    setItem.mockRestore();
    expect(ended).toHaveBeenCalled();
    // The spent refresh token isn't left for another tab to spend.
    expect(readSession()).toBeNull();
  });

  it("refuses everything once the session has ended", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-1"]) });
    const { client, tokens } = clientFor();
    tokens.end();
    await expect(client.whoami()).rejects.toThrow();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(server.grants).toEqual([]);
  });

  it("refreshes before sending a saved token that is about to expire (as after a reload)", async () => {
    saveSession(oauthSession({ oauth: { ...oauthSession().oauth!, expiresAt: Date.now() + 5_000 } }));
    const server = startServer({ valid: new Set(["at-1", "at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    const { client } = clientFor(readSession()!);
    await expect(client.whoami()).resolves.toBeTruthy();
    expect(server.grants).toEqual(["rt-1"]);
    // The expiring token never went out, though the homeserver would still have taken it.
    expect(server.sent).toEqual(["at-2"]);
  });

  it("keeps using the refresh token when the issuer doesn't rotate it", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2") });
    const { client, ended } = clientFor();
    await client.whoami();
    // at-2 stops working (no expires_in, so the SDK only finds out from the homeserver).
    server.valid = new Set(["at-3"]);
    server.grant = grantOf("at-3");
    await expect(client.whoami()).resolves.toBeTruthy();
    expect(server.grants).toEqual(["rt-1", "rt-1"]);
    expect(readSession()).toMatchObject({ accessToken: "at-3", oauth: { refreshToken: "rt-1" } });
    expect(ended).not.toHaveBeenCalled();
  });

  it("bounds retries by what the homeserver does, not by timing", async () => {
    saveSession(oauthSession());
    let n = 1;
    const server = startServer({ grant: () => grantOf(`at-${++n}`, `rt-${n}`)() });
    // Every homeserver answer takes "20 seconds".
    const now = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now + elapsed);
    server.onRequest = () => (elapsed += 20_000);
    const { client, ended } = clientFor();
    await expect(client.whoami()).rejects.toThrow();
    expect(server.grants).toEqual(["rt-1"]);
    expect(ended).toHaveBeenCalledOnce();
  }, 15_000);

  it("bounds every request's retries, however many are refused at once", async () => {
    saveSession(oauthSession());
    let n = 1;
    const server = startServer({ grant: () => grantOf(`at-${++n}`, `rt-${n}`)() });
    const { client, ended } = clientFor();
    const downloads = Array.from({ length: 70 }, (_, i) =>
      client.http.authedFetch(`https://hs.example.org/_matrix/client/v1/media/download/example.org/m${i}`),
    );
    const results = await Promise.allSettled(downloads);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(server.grants).toEqual(["rt-1"]);
    expect(ended).toHaveBeenCalledOnce();
  }, 15_000);

  it("gives a later, independent request its own retry after one failed on the network", async () => {
    saveSession(oauthSession());
    let n = 1;
    const server = startServer({ valid: new Set(["at-2"]), grant: () => grantOf(`at-${++n}`, `rt-${n}`)() });
    const { client, ended } = clientFor();
    // The retry after the first refresh never gets an answer.
    const real = vi.mocked(fetch).getMockImplementation()!;
    let drop: "armed" | "next" | "done" = "armed";
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (drop === "next" && !input.toString().includes("/oauth2/")) {
        drop = "done";
        throw new TypeError("network down");
      }
      const res = await real(input, init);
      if (drop === "armed" && input.toString().includes("/oauth2/token")) drop = "next";
      return res;
    });
    await expect(client.whoami()).rejects.toThrow();
    // Later at-2 expires, unannounced; the same request again refreshes and succeeds.
    server.valid = new Set(["at-3"]);
    await expect(client.whoami()).resolves.toBeTruthy();
    expect(server.grants).toEqual(["rt-1", "rt-2"]);
    expect(ended).not.toHaveBeenCalled();
  });

  it("downloads media with the SDK's token handling, refreshing a stale token", async () => {
    saveSession(oauthSession());
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 300) });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    const { client } = clientFor();
    await expect(downloadMxc(client, "mxc://example.org/abc", "a.txt")).resolves.toBeUndefined();
    expect(server.sent).toEqual(["at-1", "at-2"]);
    expect(server.grants).toEqual(["rt-1"]);
    disposeMedia(client);
  });

  it("doesn't send an upload once its refresh has ended the session", async () => {
    // A client whose SDK knows its token is about to expire, so it refreshes before the upload.
    saveSession(oauthSession({ oauth: { ...oauthSession().oauth!, expiresAt: Date.now() + 5_000 } }));
    const server = startServer({ valid: new Set(["at-2"]), grant: grantOf("at-2", "rt-2", 1) });
    const { client, ended } = clientFor(readSession()!);
    await client.whoami();
    await new Promise((r) => setTimeout(r, 700));
    server.grant = () => json(400, { error: "invalid_grant" });
    server.sent = [];
    await expect(uploadFile(client, new File(["secret"], "a.txt"))).rejects.toThrow();
    expect(server.grants).toEqual(["rt-1", "rt-2"]);
    expect(ended).toHaveBeenCalled();
    expect(server.sent).toEqual([]);
  });

  it("uses an expiring token it can't refresh until the homeserver refuses it", async () => {
    saveSession(oauthSession({ oauth: { ...oauthSession().oauth!, refreshToken: undefined, expiresAt: Date.now() + 5_000 } }));
    const server = startServer({ valid: new Set(["at-1"]) });
    const { client, ended } = clientFor(readSession()!);
    await expect(client.whoami()).resolves.toBeTruthy();
    expect(server.sent).toEqual(["at-1"]);
    expect(server.grants).toEqual([]);
    expect(ended).not.toHaveBeenCalled();
  });

  it("gives the SDK the endpoints saved at sign-in, not whatever the homeserver says now", async () => {
    saveSession(oauthSession());
    startServer();
    const { client } = clientFor();
    const pinned = await client.getAuthMetadata();
    expect(pinned.token_endpoint).toBe(metadata.token_endpoint);
    expect(pinned.revocation_endpoint).toBe(metadata.revocation_endpoint);
  });
});

describe("revokeOAuthSession", () => {
  it("revokes the latest saved tokens, even if another tab refreshed", async () => {
    saveSession(oauthSession({ accessToken: "at-2", oauth: { ...oauthSession().oauth!, refreshToken: "rt-2" } }));
    const revoke = vi.spyOn(OAuth2.prototype, "revokeToken").mockResolvedValue();
    await revokeOAuthSession(oauthSession());
    expect(revoke).toHaveBeenCalledWith("rt-2", "refresh_token");
    expect(revoke).toHaveBeenCalledWith("at-2", "access_token");
  });

  it("never throws", async () => {
    vi.spyOn(OAuth2.prototype, "revokeToken").mockRejectedValue(new Error("offline"));
    await expect(revokeOAuthSession(oauthSession())).resolves.toBeUndefined();
  });
});
