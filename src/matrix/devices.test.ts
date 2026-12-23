import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "matrix-js-sdk";
import { deletePage, devicesPage, signOutPlace } from "./devices";
import { OAuthTokens, keepPasswordsHome } from "./oauth";
import type { Session } from "./storage";
import { installLocks } from "../test/locks";

beforeEach(() => {
  localStorage.clear();
  installLocks();
});
afterEach(() => vi.unstubAllGlobals());

const metadata = {
  issuer: "https://auth.hs/",
  authorization_endpoint: "https://auth.hs/authorize",
  token_endpoint: "https://auth.hs/token",
  registration_endpoint: "https://auth.hs/registration",
  revocation_endpoint: "https://auth.hs/revoke",
  code_challenge_methods_supported: ["S256"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  response_modes_supported: ["query", "fragment"],
  response_types_supported: ["code"],
};
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A client signed in with OAuth, as startClient builds it. */
function oauthClient() {
  const session: Session = {
    id: "s",
    baseUrl: "https://hs.example",
    userId: "@me:hs",
    accessToken: "at",
    deviceId: "OWN",
    oauth: { issuer: "https://auth.hs/", clientId: "c", refreshToken: "rt", tokenEndpoint: metadata.token_endpoint, revocationEndpoint: metadata.revocation_endpoint },
  };
  const tokens = new OAuthTokens(session, () => {});
  return createClient({ baseUrl: session.baseUrl, accessToken: "at", userId: session.userId, deviceId: "OWN", fetchFn: keepPasswordsHome(tokens.fetch) });
}

describe("signOutPlace", () => {
  it("finds the account site for a session signed in with OAuth, whose client answers for the server otherwise", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, { ...metadata, account_management_uri: "https://auth.hs/account/", account_management_actions_supported: ["org.matrix.device_delete"] })),
    );
    expect(await signOutPlace(oauthClient())).toEqual({ at: "site", url: "https://auth.hs/account/", actions: ["org.matrix.device_delete"] });
  });

  it("keeps an OAuth session to the account site when the server can't be asked, with the page saved at sign-in if it's safe", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    const at = async (accountUrl?: string) => signOutPlace(oauthClient(), { accountUrl });
    expect(await at("https://auth.hs/saved")).toEqual({ at: "site", url: "https://auth.hs/saved", actions: [] });
    expect(await at()).toEqual({ at: "site", url: null, actions: [] });
    expect(await at("https://[")).toEqual({ at: "site", url: null, actions: [] });
  });

  it("uses none of the server's actions on the saved page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(200, { ...metadata, account_management_actions_supported: ["org.matrix.device_delete"] })));
    expect(await signOutPlace(oauthClient(), { accountUrl: "https://auth.hs/saved" })).toEqual({ at: "site", url: "https://auth.hs/saved", actions: [] });
  });

  it("asks the homeserver itself where there's no OAuth", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer(404, { errcode: "M_UNRECOGNIZED" })));
    expect(await signOutPlace(createClient({ baseUrl: "https://hs.example", accessToken: "at", userId: "@me:hs" }))).toEqual({ at: "here" });
  });
});

describe("account pages", () => {
  it("uses the older action names where only those are known, and escapes the ID", () => {
    const place = { url: "https://auth.hs/?x=1", actions: ["org.matrix.session_end", "org.matrix.sessions_list"] };
    expect(deletePage(place, "A&b=c")).toBe("https://auth.hs/?x=1&action=org.matrix.session_end&device_id=A%26b%3Dc");
    expect(devicesPage(place)).toBe("https://auth.hs/?x=1&action=org.matrix.sessions_list");
  });
  it("has no page for one device where the site offers none", () => {
    const place = { url: "https://auth.hs/", actions: [] };
    expect(deletePage(place, "A")).toBeNull();
    expect(devicesPage(place)).toBe("https://auth.hs/");
  });
});

describe("keepPasswordsHome", () => {
  it("follows no redirect when signing devices out, asked or answering", async () => {
    const sent = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => answer(200, {}));
    vi.stubGlobal("fetch", sent);
    const client = oauthClient();
    await client.deleteMultipleDevices(["A"]);
    await client.deleteMultipleDevices(["A"], { type: "m.login.password", password: "p" });
    await client.getDevices();
    expect(sent.mock.calls.map(([, init]) => init?.redirect === "error")).toEqual([true, true, false]);
  });
});
