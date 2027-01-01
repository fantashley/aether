import { beforeEach, describe, expect, it, vi } from "vitest";

// The app's file, which outlives a web view that forgot what it was last told.
const app = vi.hoisted(() => ({ file: null as string | null, fails: false, native: true, did: [] as string[] }));
vi.mock("@tauri-apps/api/core", async (real) => ({
  ...(await real<object>()),
  isTauri: () => app.native,
  invoke: async (command: string, args?: { tokens: string; sessionId: string }) => {
    await new Promise((r) => setTimeout(r, 5));
    app.did.push(command.replace("plugin:aether|", ""));
    if (app.fails) throw new Error("disk full");
    if (command.endsWith("keep_tokens")) app.file = args!.tokens;
    else if (command.endsWith("kept_tokens")) return app.file;
    else if (command.endsWith("forget_tokens") && app.file && JSON.parse(app.file).sessionId === args!.sessionId) app.file = null;
  },
}));

import { OAuthTokens, revokeOAuthSession } from "./oauth";
import { endSessionLocally } from "./session";
import { STORAGE_KEY, clearSession, readSession, recoverTokens, saveSession, type Session } from "./storage";

const session: Session = {
  id: "s1",
  baseUrl: "https://hs.example.org",
  userId: "@a:example.org",
  accessToken: "at-1",
  deviceId: "D",
  cryptoKey: btoa("k".repeat(32)),
  oauth: {
    issuer: "https://auth.example.org/",
    clientId: "c",
    refreshToken: "rt-1",
    tokenEndpoint: "https://auth.example.org/token",
    revocationEndpoint: "https://auth.example.org/revoke",
  },
};
let n = 1;
const refresh = async () => {
  const tokens = new OAuthTokens(readSession()!, () => {});
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: readSession()!.oauth!.refreshToken! });
  return (await tokens.fetch(session.oauth!.tokenEndpoint, { method: "POST", body: body.toString() })).json() as Promise<{ access_token: string }>;
};

beforeEach(() => {
  Object.assign(app, { file: null, fails: false, native: true, did: [] });
  localStorage.clear();
  n = 1;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: `at-${++n}`, refresh_token: `rt-${n}`, expires_in: 300 }))));
  saveSession(session);
});

describe("tokens kept in the app's own file", () => {
  it("has the new tokens there before they're given out, and brings them back if the web view lost them", async () => {
    const before = localStorage.getItem(STORAGE_KEY)!;
    expect((await refresh()).access_token).toBe("at-2");
    expect(JSON.parse(app.file!)).toMatchObject({ sessionId: "s1", accessToken: "at-2", refreshToken: "rt-2" });
    expect((await refresh()).access_token).toBe("at-3");

    localStorage.setItem(STORAGE_KEY, before); // As iOS left it on closing the app.
    await recoverTokens();
    expect(readSession()).toMatchObject({ ...session, accessToken: "at-3", oauth: { refreshToken: "rt-3", clientId: "c" } });
    expect((await refresh()).access_token).toBe("at-4");
  });

  it("waits for the file before the web view's copy is replaced", async () => {
    const seen: string[] = [];
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string) {
      if (key === STORAGE_KEY) seen.push(app.file ? "file first" : "too early");
    });
    await refresh();
    set.mockRestore();
    expect(seen).toEqual(["file first"]);
  });

  it("leaves newer tokens in the web view alone, as when the file couldn't be written", async () => {
    await refresh();
    app.fails = true;
    expect((await refresh()).access_token).toBe("at-3");
    app.fails = false;
    await recoverTokens();
    expect(readSession()).toMatchObject({ accessToken: "at-3", oauth: { refreshToken: "rt-3" } });
  });

  it("doesn't bring back older ones from a file that couldn't be used for a while", async () => {
    const before = localStorage.getItem(STORAGE_KEY)!;
    await refresh();
    await refresh();
    localStorage.setItem(STORAGE_KEY, before);
    app.fails = true;
    await recoverTokens();
    expect((await refresh()).access_token).toBe("at-4");
    app.fails = false;
    await recoverTokens();
    expect(readSession()).toMatchObject({ accessToken: "at-4", oauth: { refreshToken: "rt-4" } });
  });

  it.each([
    ["signing out", () => revokeOAuthSession(readSession()!)],
    ["the session's end", () => endSessionLocally(null, "s1")],
  ])("has deleted them once %s is done", async (_, end) => {
    await refresh();
    expect(app.file).not.toBeNull();
    await end();
    expect(app.file).toBeNull();
  });

  it("deletes them with the session, and when they're of another one", async () => {
    await refresh();
    clearSession("s1");
    await recoverTokens();
    expect(app.file).toBeNull();
    expect(readSession()).toBeNull();

    saveSession(session);
    await refresh();
    const other = app.file;
    saveSession({ ...session, id: "s2", accessToken: "other" });
    app.file = other; // Closed before it was deleted.
    await recoverTokens();
    await vi.waitFor(() => expect(app.file).toBeNull());
    expect(readSession()).toMatchObject({ id: "s2", accessToken: "other" });
  });

  it("starts with what the web view has if the file can't be read or makes no sense", async () => {
    app.file = "{";
    await recoverTokens();
    app.fails = true;
    await recoverTokens();
    expect(readSession()).toEqual(session);
  });

  it("asks nothing of the system in a browser", async () => {
    app.native = false;
    await refresh();
    await recoverTokens();
    clearSession("s1");
    expect(app.did).toEqual([]);
  });
});
