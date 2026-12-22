import { beforeEach, describe, expect, it, vi } from "vitest";
import { rememberVersions } from "./serverVersions";
import { clearSession, saveSession } from "./storage";

const BASE = "https://hs.example";
const URL_ = `${BASE}/_matrix/client/versions`;
const AUTH = { headers: { Authorization: "Bearer t" } };
const answer = (...versions: string[]) => new Response(JSON.stringify({ versions }), { status: 200 });
const versionsOf = async (r: Response) => ((await r.json()) as { versions: string[] }).versions;
const settle = () => new Promise((r) => setTimeout(r, 0));

const session = (id: string) => ({ id, baseUrl: BASE, userId: "@me:hs", accessToken: "t" });
beforeEach(() => {
  localStorage.clear();
  saveSession(session("s1"));
});

describe("remembering what the server supports", () => {
  it("asks the first time, then answers at once from the last answer, and keeps the newer one", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    let reply!: (r: Response) => void;
    const send = vi.fn(() => new Promise<Response>((r) => (reply = r)));
    const get = rememberVersions(send, BASE, "s1");
    expect(await versionsOf(await get(URL_, AUTH))).toEqual(["v1.1"]);
    expect(send).toHaveBeenCalledTimes(1);
    reply(answer("v1.2"));
    await settle();
    expect(await versionsOf(await rememberVersions(async () => Promise.reject(new Error("offline")), BASE, "s1")(URL_, AUTH))).toEqual(["v1.2"]);
  });

  it("asks the server when it's asked again, as when the SDK checks later", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    const get = rememberVersions(async () => answer("v1.2"), BASE, "s1");
    await get(URL_, AUTH);
    expect(await versionsOf(await get(URL_, AUTH))).toEqual(["v1.2"]);
  });

  it("never uses another server's or session's answer, or keeps a failure or nonsense", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    for (const [base, id] of [["https://other.example", "s1"], [BASE, "s2"]]) {
      const send = vi.fn(async () => new Response("<html>", { status: 200 }));
      await rememberVersions(send, base, id)(`${base}/_matrix/client/versions`, AUTH);
      expect(send).toHaveBeenCalledTimes(1);
    }
    await rememberVersions(async () => new Response("{}", { status: 502 }), BASE, "s1")(URL_, AUTH);
    await settle();
    expect(await versionsOf(await rememberVersions(async () => answer("x"), BASE, "s1")(URL_, AUTH))).toEqual(["v1.1"]);
  });

  it("leaves every other request alone", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const init = { method: "GET" };
    await rememberVersions(send, BASE, "s1")(`${BASE}/_matrix/client/v3/sync`, init);
    expect(send).toHaveBeenCalledWith(`${BASE}/_matrix/client/v3/sync`, init);
  });

  it("is forgotten with the session", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    expect(localStorage.getItem("aether.serverVersions")).not.toBeNull();
    clearSession("s1");
    expect(localStorage.getItem("aether.serverVersions")).toBeNull();
  });

  it("isn't brought back by an answer that comes after the session ended or was replaced", async () => {
    for (const next of [() => clearSession("s1"), () => saveSession(session("s2"))]) {
      saveSession(session("s1"));
      let reply!: (r: Response) => void;
      const asked = rememberVersions(() => new Promise((r) => (reply = r)), BASE, "s1")(URL_, AUTH);
      next();
      reply(answer("v1.1"));
      await asked;
      await settle();
      expect(localStorage.getItem("aether.serverVersions")).toBeNull();
    }
  });

  it("goes when another session is saved over it", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    saveSession(session("s2"));
    expect(localStorage.getItem("aether.serverVersions")).toBeNull();
  });

  it("says when the server's answer has changed, not when it's the same", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    const onNewer = vi.fn();
    await rememberVersions(async () => answer("v1.1"), BASE, "s1", { onNewer })(URL_, AUTH);
    await settle();
    expect(onNewer).not.toHaveBeenCalled();
    await rememberVersions(async () => answer("v1.2"), BASE, "s1", { onNewer })(URL_, AUTH);
    await settle();
    expect(onNewer).toHaveBeenCalledTimes(1);
  });

  it("neither uses nor keeps an answer for a request without the token", async () => {
    await rememberVersions(async () => answer("v1.1"), BASE, "s1")(URL_, AUTH);
    await settle();
    expect(await versionsOf(await rememberVersions(async () => answer("other"), BASE, "s1")(URL_))).toEqual(["other"]);
    await settle();
    expect(localStorage.getItem("aether.serverVersions")).toContain("v1.1");
  });

  it("gives up on a silent server after a while, if told to", async () => {
    await expect(rememberVersions(() => new Promise(() => {}), BASE, "s1", { patience: 5 })(URL_, AUTH)).rejects.toThrow(/in time/);
  });

  it("doesn't say so when the answer came in time but took longer to keep", async () => {
    const onNewer = vi.fn();
    const slow = answer("v1.4");
    const text = new Promise<string>((r) => setTimeout(() => r(JSON.stringify({ versions: ["v1.4"] })), 30));
    slow.clone = () => ({ text: () => text }) as unknown as Response;
    await rememberVersions(async () => slow, BASE, "s1", { patience: 10, onNewer })(URL_, AUTH);
    await new Promise((r) => setTimeout(r, 60));
    expect(onNewer).not.toHaveBeenCalled();
  });

  it("says so when the first answer comes only after that", async () => {
    const onNewer = vi.fn();
    let answerNow = (_: Response) => {};
    const get = rememberVersions(() => new Promise((r) => (answerNow = r)), BASE, "s1", { patience: 5, onNewer });
    await expect(get(URL_, AUTH)).rejects.toThrow(/in time/);
    answerNow(answer("v1.4"));
    await settle();
    expect(onNewer).toHaveBeenCalledTimes(1);
  });
});
