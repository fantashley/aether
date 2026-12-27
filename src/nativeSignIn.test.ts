import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  current: null as string[] | null,
  opened: null as ((urls: string[]) => void) | null,
  openUrl: vi.fn(async (_: string) => {}),
}));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => true, invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: tauri.openUrl }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: vi.fn(), message: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ removeActive: vi.fn(), onAction: async () => {} }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => tauri.current,
  onOpenUrl: async (f: (urls: string[]) => void) => void (tauri.opened = f),
}));

import { setUpNative } from "./native";
import { answersSignIn, dropPendingSignIn } from "./matrix/oauth";
import { saveSession } from "./matrix/storage";

const KEY = "aether.oauth.pending";
const REDIRECT = "com.fantashley.aether:/?oauth_callback=abc";
const ANSWER = `${REDIRECT}#code=c&state=s`;
// Kept where it outlives the app being closed while the browser is in front.
const pend = (createdAt = Date.now()) => localStorage.setItem(KEY, JSON.stringify({ v: 1, redirectUri: REDIRECT, state: "s", createdAt }));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  pend();
});

describe("addresses opened in the app", () => {
  it("takes the answer to the sign-in under way", () => {
    expect(answersSignIn(ANSWER)).toBe(true);
    expect(answersSignIn(ANSWER.replace(":/", ":///"))).toBe(true); // As iOS gives it.
    expect(answersSignIn(`${REDIRECT}#error=access_denied&state=s`)).toBe(true);
  });

  it.each([
    ["another state", `${REDIRECT}#code=c&state=x`],
    ["no state", `${REDIRECT}#code=c`],
    ["two states", `${REDIRECT}#code=c&state=s&state=x`],
    ["another issuer", "com.fantashley.aether:/?oauth_callback=xyz#code=c&state=s"],
    ["a host", "com.fantashley.aether://evil/?oauth_callback=abc#code=c&state=s"],
    ["a host and no path", "com.fantashley.aether://evil?oauth_callback=abc#code=c&state=s"],
    ["another path", "com.fantashley.aether:/x?oauth_callback=abc#code=c&state=s"],
    ["more in the query", "com.fantashley.aether:/?oauth_callback=abc&x=1#code=c&state=s"],
    ["no answer", REDIRECT],
    ["another link", "com.fantashley.aether:/room"],
  ])("ignores one with %s, and goes on waiting", (_, url) => {
    expect(answersSignIn(url)).toBe(false);
    expect(localStorage.getItem(KEY)).not.toBeNull();
    expect(answersSignIn(ANSWER)).toBe(true);
  });

  it("ignores an answer that is late, repeated, or comes when signed in", () => {
    pend(Date.now() - 16 * 60_000);
    expect(answersSignIn(ANSWER)).toBe(false);
    pend();
    saveSession({ id: "1", baseUrl: "https://example.org", userId: "@a:b", accessToken: "t", deviceId: "D" } as Parameters<typeof saveSession>[0]);
    expect(answersSignIn(ANSWER)).toBe(false);
    localStorage.clear();
    dropPendingSignIn();
    expect(answersSignIn(ANSWER)).toBe(false);
  });

  it("doesn't load again for what isn't an answer, however it comes and however often", async () => {
    const replace = vi.fn();
    vi.stubGlobal("location", { ...location, replace });
    vi.stubGlobal("Notification", vi.fn());
    const bad = `${REDIRECT}#code=c&state=x`;
    tauri.current = [bad]; // Kept across page loads.
    setUpNative(answersSignIn);
    setUpNative(answersSignIn);
    await vi.waitFor(() => expect(tauri.opened).not.toBeNull());
    tauri.opened!([bad]);
    tauri.opened!([bad]);
    await new Promise((r) => setTimeout(r));
    expect(replace).not.toHaveBeenCalled();
    tauri.opened!([bad, ANSWER]);
    expect(replace).toHaveBeenCalledExactlyOnceWith("/?oauth_callback=abc#code=c&state=s");
    vi.unstubAllGlobals();
  });
});
