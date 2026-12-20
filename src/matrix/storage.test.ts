import { beforeEach, describe, expect, it } from "vitest";
import { STORAGE_KEY, clearSession, loadSession, readSession, saveSession, type Session } from "./storage";

const session: Session = { id: "s1", baseUrl: "https://hs.example.org", userId: "@a:example.org", accessToken: "t" };

beforeEach(() => localStorage.clear());

describe("session storage", () => {
  it("round-trips a session", () => {
    saveSession(session);
    expect(readSession()).toEqual(session);
  });

  it("gives sessions saved before OAuth support a stable id, without rewriting them", () => {
    const legacy = JSON.stringify({ baseUrl: "https://hs.example.org", userId: "@a:example.org", accessToken: "t", deviceId: "D" });
    localStorage.setItem(STORAGE_KEY, legacy);
    expect(readSession()?.id).toBe("legacy:@a:example.org:D");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(legacy);
  });

  it("discards records it can't use at startup", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...session, baseUrl: "http://hs.example.org" }));
    expect(loadSession()).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("discards an OAuth session whose token endpoint isn't HTTPS", () => {
    const oauth = { issuer: "https://a/", clientId: "c", tokenEndpoint: "http://a.example.org/t", revocationEndpoint: "https://a/r" };
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...session, oauth }));
    expect(readSession()).toBeNull();
  });

  it("only clears the session it was asked to", () => {
    saveSession({ ...session, id: "newer" });
    clearSession("s1");
    expect(readSession()?.id).toBe("newer");
    clearSession("newer");
    expect(readSession()).toBeNull();
  });
});
