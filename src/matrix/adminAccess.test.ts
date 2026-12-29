import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixClient, OAuth2, type ValidatedAuthMetadata } from "matrix-js-sdk";
import {
  ADMIN_SCOPE,
  LONGEST_MS,
  adminAdapter,
  adminReachable,
  adminState,
  beginAdminAccess,
  captureAdminCallback,
  endAdminAccess,
  finishAdminAccess,
  keepAdminFor,
  type AdminAccess,
} from "./adminAccess";
import { captureOAuthCallback, completeOAuthSignIn } from "./oauth";
import { clearSession, readSession, saveSession, type Session } from "./storage";
import { installLocks } from "../test/locks";

const HS = "https://hs.example.org";
const AUTH = "https://auth.example.org";
const metadata: ValidatedAuthMetadata = {
  issuer: `${AUTH}/`,
  authorization_endpoint: `${AUTH}/authorize`,
  token_endpoint: `${AUTH}/oauth2/token`,
  registration_endpoint: `${AUTH}/oauth2/registration`,
  revocation_endpoint: `${AUTH}/oauth2/revoke`,
  code_challenge_methods_supported: ["S256"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  response_modes_supported: ["query", "fragment"],
  response_types_supported: ["code"],
};
const session: Session = {
  id: "s1",
  baseUrl: HS,
  userId: "@me:example.org",
  accessToken: "everyday",
  deviceId: "DEV",
  oauth: { issuer: `${AUTH}/`, clientId: "c", tokenEndpoint: metadata.token_endpoint, revocationEndpoint: metadata.revocation_endpoint, refreshToken: "everyday-refresh" },
};

interface Sent {
  method: string;
  url: URL;
  init: RequestInit;
  body: URLSearchParams;
  bearer: string | null;
}
let sent: Sent[];
/** What the servers answer: changed by tests. */
let answer: (r: Sent) => Response | Promise<Response> | undefined;
let whoami: string;
let issued: number;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const revoked = () => sent.filter((r) => r.url.pathname === "/oauth2/revoke").map((r) => r.body.get("token"));
const adminReads = () => sent.filter((r) => r.url.pathname.startsWith("/_synapse"));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  installLocks();
  history.replaceState(null, "", "/");
  saveSession(session);
  sent = [];
  answer = () => undefined;
  whoami = session.userId;
  issued = 0;
  vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockResolvedValue(metadata);
  vi.spyOn(OAuth2, "registerClient").mockResolvedValue("admin-client");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const r: Sent = {
        method: init.method ?? "GET",
        url: new URL(input.toString()),
        init,
        body: new URLSearchParams(init.body instanceof URLSearchParams || typeof init.body === "string" ? init.body : ""),
        bearer: new Headers(init.headers).get("Authorization"),
      };
      sent.push(r);
      const special = await answer(r);
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (special) return special;
      if (r.url.pathname === "/oauth2/token") {
        issued++;
        return json(200, { access_token: `admin-${issued}`, token_type: "Bearer", expires_in: 300, scope: ADMIN_SCOPE });
      }
      if (r.url.pathname.endsWith("/account/whoami")) return json(200, { user_id: whoami });
      if (r.url.pathname.startsWith("/_synapse")) return json(200, { total: 8 });
      return json(200, {});
    }),
  );
});

afterEach(() => {
  endAdminAccess();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function begin(): Promise<URL> {
  let opened = "";
  await beginAdminAccess(undefined, { ...adminAdapter, launch: (url) => (opened = url) });
  return new URL(opened);
}
const answerTo = (auth: URL, fragment: Record<string, string> = {}) => ({
  url: auth.searchParams.get("redirect_uri")!,
  params: new URLSearchParams({ state: auth.searchParams.get("state")!, code: "code-1", ...fragment }),
});
async function getAccess(): Promise<AdminAccess> {
  await finishAdminAccess(answerTo(await begin()));
  const state = adminState();
  if (state.kind !== "ready") throw new Error(`not ready: ${JSON.stringify(state)}`);
  return state.access;
}
const failure = () => {
  const s = adminState();
  return s.kind === "failed" ? s.message : s.kind;
};
const stored = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);

describe("adminReachable", () => {
  it("asks without a token, and wants Synapse's own refusal", async () => {
    answer = () => json(401, { errcode: "M_MISSING_TOKEN" });
    await expect(adminReachable()).resolves.toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].bearer).toBeNull();
    expect(sent[0].url.href).toBe(`${HS}/_synapse/admin/v2/users?limit=1`);
    expect(sent[0].init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
  });

  it.each([
    ["a proxy's 404", () => new Response("<html>", { status: 404 })],
    ["another server's 401", () => new Response("<html>", { status: 401 })],
    ["another refusal", () => json(403, { errcode: "M_FORBIDDEN" })],
    ["an answer without a token", () => json(200, { users: [] })],
    ["no connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("isn't there with %s", async (_what, res) => {
    answer = res;
    await expect(adminReachable()).resolves.toBe(false);
  });

  it("doesn't ask when signed in with a password or token", async () => {
    saveSession({ ...session, oauth: undefined });
    await expect(adminReachable()).resolves.toBe(false);
    expect(sent).toHaveLength(0);
  });
});

describe("beginAdminAccess", () => {
  it("asks for the admin scope, with no device, as its own client and address", async () => {
    const auth = await begin();
    expect(auth.searchParams.get("scope")).toBe("urn:matrix:client:api:* urn:synapse:admin:*");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(auth.searchParams.get("redirect_uri")).toMatch(/\/\?admin_callback=[0-9a-f]{16}$/);
    expect(vi.mocked(OAuth2.registerClient).mock.calls[0][1]).toMatchObject({ client_name: "Aether server admin", grant_types: ["authorization_code"] });
    expect(sessionStorage.getItem("aether.oauth.pending")).toBeNull();
  });

  it("refuses another sign-in server than the one you signed in with", async () => {
    vi.mocked(MatrixClient.prototype.getAuthMetadata).mockResolvedValue({ ...metadata, issuer: "https://evil.example.org/" });
    await expect(begin()).rejects.toThrow(/has changed/);
    expect(OAuth2.registerClient).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("isn't left waiting when it can't leave the page", async () => {
    await expect(beginAdminAccess(undefined, { ...adminAdapter, launch: () => Promise.reject(new Error("no")) })).rejects.toThrow("no");
    expect(sessionStorage.length).toBe(0);
  });
});

describe("asking, when it's no longer wanted", () => {
  /** Hold up one of the steps; returns what lets it go on. */
  function hold(step: "discovery" | "registration"): () => void {
    let go!: () => void;
    const wait = new Promise<void>((ok) => (go = ok));
    if (step === "discovery") vi.mocked(MatrixClient.prototype.getAuthMetadata).mockImplementationOnce(() => wait.then(() => metadata));
    else vi.mocked(OAuth2.registerClient).mockImplementationOnce(() => wait.then(() => "admin-client"));
    return go;
  }
  const launch = vi.fn();
  beforeEach(() => void launch.mockReset());

  it.each(["discovery", "registration"] as const)("doesn't leave the page after being canceled during %s", async (step) => {
    const cancel = new AbortController();
    for (const change of [() => cancel.abort(), () => endAdminAccess(), () => keepAdminFor(null), () => saveSession({ ...session, id: "s2" }), () => clearSession()]) {
      localStorage.removeItem("aether.oauth.clients");
      saveSession(session);
      const go = hold(step);
      const asked = beginAdminAccess(change.toString().includes("abort") ? cancel.signal : undefined, { ...adminAdapter, launch });
      await vi.waitFor(() => expect(step === "discovery" ? MatrixClient.prototype.getAuthMetadata : OAuth2.registerClient).toHaveBeenCalled());
      change();
      go();
      await expect(asked).rejects.toThrow(/canceled/);
      vi.mocked(MatrixClient.prototype.getAuthMetadata).mockClear();
      vi.mocked(OAuth2.registerClient).mockClear();
    }
    expect(launch).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("only the newest request leaves, and an older one's end leaves its record alone", async () => {
    const go = hold("discovery");
    const older = beginAdminAccess(undefined, { ...adminAdapter, launch });
    const auth = await begin();
    go();
    await expect(older).rejects.toThrow(/canceled/);
    expect(launch).not.toHaveBeenCalled();
    await finishAdminAccess(answerTo(auth));
    expect(adminState().kind).toBe("ready");
  });
});

describe("the two answers aren't interchangeable", () => {
  it("each is only taken by its own", async () => {
    history.replaceState(null, "", "/?admin_callback=abc#state=1&code=2");
    expect(captureOAuthCallback(false)).toBeNull();
    const callback = captureAdminCallback()!;
    expect(callback.params.get("code")).toBe("2");
    expect(location.href).not.toMatch(/code|admin_callback/);
    history.replaceState(null, "", "/?oauth_callback=abc#state=1&code=2");
    expect(captureAdminCallback()).toBeNull();
  });

  it("an answer about admin access can't sign anyone in", async () => {
    const callback = answerTo(await begin());
    await expect(completeOAuthSignIn(callback)).rejects.toThrow(/wasn't started/);
    expect(readSession()).toEqual(session);
    expect(issued).toBe(0);
  });
});

describe("finishAdminAccess", () => {
  it("has access, and stores nothing of it", async () => {
    const access = await getAccess();
    await access.read("users", { from: "0" });
    expect(stored()).not.toMatch(/admin-1|"total"/);
    expect(sessionStorage.length).toBe(0);
    expect(readSession()).toEqual(session);
  });

  it.each([
    ["another state", { state: "x" }, /didn't match/],
    ["another issuer", { iss: "https://evil.example.org/" }, /wrong server/],
    ["both a code and an error", { error: "x" }, /malformed/],
  ])("refuses %s before using the code", async (_what, fragment, message) => {
    await finishAdminAccess(answerTo(await begin(), fragment));
    expect(failure()).toMatch(message);
    expect(issued).toBe(0);
  });

  it("refuses an answer to another address, one too late, and one used before", async () => {
    const callback = answerTo(await begin());
    await finishAdminAccess({ ...callback, url: `${location.origin}/?admin_callback=other` });
    expect(failure()).toMatch(/wrong address/);
    await finishAdminAccess(callback);
    expect(failure()).toMatch(/already used/);
    vi.useFakeTimers({ toFake: ["Date"] });
    const late = answerTo(await begin());
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await finishAdminAccess(late);
    expect(failure()).toMatch(/too long/);
    expect(issued).toBe(0);
  });

  it("says so when it isn't approved", async () => {
    const auth = await begin();
    await finishAdminAccess({ url: auth.searchParams.get("redirect_uri")!, params: new URLSearchParams({ state: auth.searchParams.get("state")!, error: "access_denied" }) });
    expect(failure()).toMatch(/wasn't approved/);
  });

  it("gives up access approved by someone else", async () => {
    whoami = "@other:example.org";
    await finishAdminAccess(answerTo(await begin()));
    expect(failure()).toMatch(/approved as @other:example.org/);
    expect(revoked()).toEqual(["admin-1"]);
  });

  it("gives up access without the admin scope", async () => {
    answer = (r) => (r.url.pathname === "/oauth2/token" ? json(200, { access_token: "less", token_type: "Bearer", scope: "urn:matrix:client:api:*" }) : undefined);
    await finishAdminAccess(answerTo(await begin()));
    expect(failure()).toMatch(/didn't give admin access/);
    expect(revoked()).toEqual(["less"]);
  });

  it.each([
    ["signed out", () => clearSession()],
    ["signed in anew", () => saveSession({ ...session, id: "s2" })],
    ["closed", () => endAdminAccess()],
  ])("gives it up when %s while it was on its way", async (_what, change) => {
    const callback = answerTo(await begin());
    answer = (r) => void (r.url.pathname.endsWith("/account/whoami") && change());
    await finishAdminAccess(callback);
    expect(adminState().kind).not.toBe("ready");
    expect(revoked()).toEqual(["admin-1"]);
  });
});

describe("closing it while it's on its way", () => {
  it.each([
    ["closed", () => endAdminAccess()],
    ["left with the page", () => void window.dispatchEvent(new Event("pagehide"))],
    ["signed out", () => keepAdminFor(null)],
  ])("gives up what was issued at once when %s, not waiting for whoami", async (_what, close) => {
    const callback = answerTo(await begin());
    let arrive!: (r: Response) => void;
    answer = (r) => (r.url.pathname.endsWith("/account/whoami") ? new Promise((ok) => (arrive = ok)) : undefined);
    const finishing = finishAdminAccess(callback);
    await vi.waitFor(() => expect(arrive).toBeDefined());
    close();
    expect(revoked()).toEqual(["admin-1"]);
    arrive(json(200, { user_id: whoami }));
    await finishing;
    expect(adminState().kind).toBe("none");
    expect(revoked()).toEqual(["admin-1"]);
  });
});

describe("the deadline, while it's still being checked who it's for", () => {
  /** Admin access that lasts a day, by the sign-in server's word, with whoami held up. */
  async function stall() {
    const callback = answerTo(await begin());
    let arrive!: (r: Response) => void;
    answer = (r) =>
      r.url.pathname === "/oauth2/token"
        ? json(200, { access_token: "a", token_type: "Bearer", expires_in: 86_400 })
        : r.url.pathname.endsWith("/account/whoami")
          ? new Promise((ok) => (arrive = ok))
          : undefined;
    const finishing = finishAdminAccess(callback);
    await vi.waitFor(() => expect(arrive).toBeDefined());
    return { finishing, arrive };
  }

  it("ends it, and a late answer doesn't bring it back", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { finishing, arrive } = await stall();
    vi.advanceTimersByTime(LONGEST_MS - 1000);
    expect(adminState().kind).toBe("finishing");
    vi.advanceTimersByTime(1000);
    expect(failure()).toMatch(/only lasts/);
    expect(revoked()).toEqual(["a"]);
    arrive(json(200, { user_id: whoami }));
    await finishing;
    expect(failure()).toMatch(/only lasts/);
    expect(revoked()).toEqual(["a"]);
  });

  it("goes by the clock there too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { finishing, arrive } = await stall();
    vi.setSystemTime(Date.now() + LONGEST_MS);
    arrive(json(200, { user_id: whoami }));
    await finishing;
    expect(failure()).toMatch(/only lasts/);
    expect(revoked()).toEqual(["a"]);
  });
});

describe("AdminAccess", () => {
  it("sends nothing, and is given up, once the session is gone, even before the app says so", async () => {
    for (const leave of [() => clearSession(), () => saveSession({ ...session, id: "s2" })]) {
      saveSession(session);
      const access = await getAccess();
      const [reads, before] = [adminReads().length, revoked().length];
      leave();
      await expect(access.read("users")).rejects.toThrow(/signed out/);
      expect(adminReads()).toHaveLength(reads);
      expect(revoked()).toHaveLength(before + 1);
    }
  });

  it("passes on that a read was called off, also while its answer comes in", async () => {
    const access = await getAccess();
    const off = new AbortController();
    answer = (r) =>
      r.url.pathname.endsWith("/users")
        ? ({ ok: true, status: 200, json: async () => (off.abort(), Promise.reject(new DOMException("off", "AbortError"))) } as unknown as Response)
        : undefined;
    await expect(access.read("users", undefined, off.signal)).rejects.toThrow("off");
    expect(adminState().kind).toBe("ready");
  });

  it("sends nothing for a page that isn't one of the three", async () => {
    const access = await getAccess();
    const before = sent.length;
    for (const page of ["event_reports", ".evil.example.org", "toString", "__proto__"]) {
      await expect(access.read(page as "users")).rejects.toThrow(/doesn't read/);
    }
    expect(sent).toHaveLength(before);
  });

  it("only gets the three pages, from the homeserver, following no redirect", async () => {
    const access = await getAccess();
    for (const page of ["version", "users", "rooms"] as const) await access.read(page, { search_term: "a/../b?c" });
    expect(adminReads().map((r) => [r.method, r.url.origin, r.url.pathname])).toEqual([
      ["GET", HS, "/_synapse/admin/v1/server_version"],
      ["GET", HS, "/_synapse/admin/v2/users"],
      ["GET", HS, "/_synapse/admin/v1/rooms"],
    ]);
    for (const r of adminReads()) {
      expect(r.bearer).toBe("Bearer admin-1");
      expect(r.init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
    }
    // Nor does anything else that carries a token or code.
    for (const r of sent) expect(r.init.redirect, r.url.href).toBe("error");
  });

  it("gives everything up when closed, once, and reads no more", async () => {
    const access = await getAccess();
    endAdminAccess();
    endAdminAccess();
    expect(adminState().kind).toBe("none");
    expect(revoked()).toEqual(["admin-1"]);
    expect(sent.filter((r) => r.url.pathname === "/oauth2/revoke").every((r) => r.init.keepalive)).toBe(true);
    await expect(access.read("users")).rejects.toThrow(/has ended/);
    expect(adminReads()).toHaveLength(0);
  });

  it("gives it up when the page goes, and when the session does", async () => {
    await getAccess();
    window.dispatchEvent(new Event("pagehide"));
    expect(revoked()).toHaveLength(1);
    await getAccess();
    keepAdminFor("s1");
    expect(adminState().kind).toBe("ready");
    keepAdminFor(null);
    expect(adminState().kind).toBe("none");
    await getAccess();
    keepAdminFor("s2");
    expect(adminState().kind).toBe("none");
    expect(revoked()).toHaveLength(3);
  });

  it("passes on nothing that comes in after it was closed", async () => {
    const access = await getAccess();
    let arrive!: (r: Response) => void;
    answer = (r) => (r.url.pathname.startsWith("/_synapse") ? new Promise((ok) => (arrive = ok)) : undefined);
    const reading = access.read("users");
    await vi.waitFor(() => expect(arrive).toBeDefined());
    endAdminAccess();
    arrive(json(200, { users: ["secret"] }));
    await expect(reading).rejects.toThrow(/has ended/);
  });

  it("gives up a refresh token too, if it was given one, and never uses it", async () => {
    answer = (r) => (r.url.pathname === "/oauth2/token" ? json(200, { access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 300 }) : undefined);
    await getAccess();
    endAdminAccess();
    expect(revoked()).toEqual(["r", "a"]);
    expect(sent.filter((r) => r.body.get("grant_type") === "refresh_token")).toHaveLength(0);
  });

  it("ends, saying why, when it's refused; the everyday session stays", async () => {
    let access = await getAccess();
    answer = (r) => (r.url.pathname.startsWith("/_synapse") ? json(403, { errcode: "M_FORBIDDEN" }) : undefined);
    await expect(access.read("users")).rejects.toThrow(/isn't an admin/);
    expect(failure()).toMatch(/isn't an admin/);

    answer = () => undefined;
    access = await getAccess();
    answer = (r) => (r.url.pathname.startsWith("/_synapse") ? json(401, { errcode: "M_UNKNOWN_TOKEN" }) : undefined);
    await expect(access.read("users")).rejects.toThrow(/no longer accepts/);
    expect(readSession()).toEqual(session);
  });

  it("stays, for another try, when it's only the connection or a limit", async () => {
    const access = await getAccess();
    answer = (r) => (r.url.pathname.startsWith("/_synapse") ? Promise.reject(new TypeError("Failed to fetch")) : undefined);
    await expect(access.read("users")).rejects.toThrow(/Couldn't reach/);
    answer = (r) => (r.url.pathname.startsWith("/_synapse") ? json(429, {}) : undefined);
    await expect(access.read("users")).rejects.toThrow(/Too many/);
    answer = () => undefined;
    await expect(access.read("users")).resolves.toEqual({ total: 8 });
  });

  it.each([
    ["when the token expires", 300, 300_000],
    ["after 15 minutes, for a token that lasts longer", 86_400, LONGEST_MS],
    ["after 15 minutes, for one that doesn't say", undefined, LONGEST_MS],
  ])("ends %s, however much it's used", async (_what, expires_in, lasts) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    answer = (r) => (r.url.pathname === "/oauth2/token" ? json(200, { access_token: "a", token_type: "Bearer", expires_in }) : undefined);
    const access = await getAccess();
    vi.advanceTimersByTime(lasts - 1000);
    await access.read("users");
    expect(adminState().kind).toBe("ready");
    vi.advanceTimersByTime(1000);
    expect(failure()).toMatch(/only lasts a few minutes/);
    expect(revoked()).toEqual(["a"]);
  });

  it("goes by the clock when the timer didn't run, as after sleep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const access = await getAccess();
    vi.setSystemTime(Date.now() + 300_000);
    await expect(access.read("users")).rejects.toThrow(/only lasts/);
    expect(adminReads()).toHaveLength(0);
    expect(revoked()).toEqual(["admin-1"]);
  });
});
