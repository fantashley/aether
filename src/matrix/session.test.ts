import { describe, expect, it, vi } from "vitest";
import { AutoDiscovery } from "matrix-js-sdk";
import { loginWithPassword, resolveHomeserver, secureBaseUrl, signOut } from "./session";
import { readSession, saveSession, withSessionLock, type Session } from "./storage";
import { installLocks } from "../test/locks";

describe("secureBaseUrl", () => {
  it("accepts HTTPS and normalizes the trailing slash", () => {
    expect(secureBaseUrl("https://matrix.org/")).toBe("https://matrix.org");
    expect(secureBaseUrl("https://hs.example.org/prefix/")).toBe("https://hs.example.org/prefix");
  });

  it("allows plain HTTP only on this machine", () => {
    expect(secureBaseUrl("http://localhost:8008")).toBe("http://localhost:8008");
    expect(secureBaseUrl("http://127.0.0.1:8008")).toBe("http://127.0.0.1:8008");
    expect(secureBaseUrl("http://[::1]:8008")).toBe("http://[::1]:8008");
    expect(() => secureBaseUrl("http://example.org")).toThrow(/HTTPS/);
  });

  it("rejects other schemes, credentials, queries and fragments", () => {
    for (const bad of ["ftp://x.org", "javascript:alert(1)", "https://u:p@x.org", "https://x.org/?a=1", "https://x.org/#f", "nope"]) {
      expect(() => secureBaseUrl(bad), bad).toThrow();
    }
  });
});

describe("resolveHomeserver", () => {
  type Config = Awaited<ReturnType<typeof AutoDiscovery.findClientConfig>>;
  const discovery = (state: string, base_url: string | null = null) =>
    vi.spyOn(AutoDiscovery, "findClientConfig").mockResolvedValue({
      "m.homeserver": { state, error: null, base_url },
      "m.identity_server": { state: AutoDiscovery.PROMPT, error: null, base_url: null },
    } as unknown as Config);

  it("uses a full URL as typed, without discovery", async () => {
    const spy = discovery(AutoDiscovery.SUCCESS, "https://elsewhere.org");
    await expect(resolveHomeserver("https://hs.example.org/")).resolves.toBe("https://hs.example.org");
    expect(spy).not.toHaveBeenCalled();
  });

  it("follows a valid .well-known", async () => {
    discovery(AutoDiscovery.SUCCESS, "https://matrix-client.example.org");
    await expect(resolveHomeserver("example.org")).resolves.toBe("https://matrix-client.example.org");
  });

  it("takes the domain from a user ID", async () => {
    const spy = discovery(AutoDiscovery.SUCCESS, "https://hs.example.org");
    await resolveHomeserver("", "@alice:example.org");
    expect(spy).toHaveBeenCalledWith("example.org");
  });

  it("falls back to the bare domain only when there is no .well-known", async () => {
    discovery(AutoDiscovery.PROMPT);
    await expect(resolveHomeserver("example.org")).resolves.toBe("https://example.org");
  });

  it("refuses to guess when discovery fails", async () => {
    discovery(AutoDiscovery.FAIL_PROMPT);
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/full address/);
    discovery(AutoDiscovery.FAIL_ERROR);
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/full address/);
  });

  it("refuses a discovered homeserver that isn't HTTPS", async () => {
    discovery(AutoDiscovery.SUCCESS, "http://hs.example.org");
    await expect(resolveHomeserver("example.org")).rejects.toThrow(/HTTPS/);
  });
});

describe("signOut", () => {
  const session: Session = {
    id: "s1",
    baseUrl: "https://matrix.example.org",
    userId: "@alice:example.org",
    accessToken: "at-1",
    deviceId: "DEV",
    oauth: {
      issuer: "https://auth.example.org/",
      clientId: "client-1",
      refreshToken: "rt-1",
      tokenEndpoint: "https://auth.example.org/token",
      revocationEndpoint: "https://auth.example.org/revoke",
    },
  };

  it("resolves only once the saved session is gone, even if revocation fails", async () => {
    localStorage.clear();
    installLocks();
    saveSession(session);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    // Another tab holds the session lock for a while.
    let release!: () => void;
    const held = withSessionLock(() => new Promise<void>((r) => (release = r)));
    let done = false;
    let savedWhenDone: unknown = "unset";
    const signingOut = signOut(null, session).then(() => {
      done = true;
      savedWhenDone = readSession();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(readSession()).not.toBeNull();
    release();
    await held;
    await signingOut;
    expect(savedWhenDone).toBeNull();
  });
});

describe("signOut with no client, as when encryption couldn't start", () => {
  it("still signs out at the server", async () => {
    installLocks();
    const session: Session = { id: "s1", baseUrl: "https://matrix.example.org", userId: "@alice:example.org", accessToken: "at-1", deviceId: "DEV" };
    saveSession(session);
    const fetch = vi.fn(async (..._: unknown[]) => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    await signOut(null, session);
    const [url, opts] = fetch.mock.calls.find(([u]) => String(u).endsWith("/logout"))! as [unknown, RequestInit];
    expect(String(url)).toContain("https://matrix.example.org/");
    expect(new Headers(opts.headers).get("Authorization")).toBe("Bearer at-1");
    expect(readSession()).toBeNull();
  });
});

describe("loginWithPassword", () => {
  it("doesn't follow a redirect with the password, and says why", async () => {
    const fetchFn = vi.fn(async (_url: unknown, _init?: RequestInit) => ({ type: "opaqueredirect", status: 0, ok: false }) as Response);
    vi.stubGlobal("fetch", fetchFn);
    await expect(loginWithPassword("https://hs.example.org", "me", "secret")).rejects.toThrow(/won't send your password/);
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("passes on what the homeserver says otherwise", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ errcode: "M_FORBIDDEN", error: "no" }), { status: 403, headers: { "Content-Type": "application/json" } })));
    await expect(loginWithPassword("https://hs.example.org", "me", "secret")).rejects.toMatchObject({ errcode: "M_FORBIDDEN" });
  });
});
