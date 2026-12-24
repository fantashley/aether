import { afterEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { IGNORE_WAIT_MS, setIgnored, Unconfirmed } from "./ignore";

/** A client over a server that has this list; sync never brings any of it back. */
function server(content: Record<string, unknown> | null) {
  const s = { content };
  const put = vi.fn(async (next: Record<string, unknown>) => {
    await Promise.resolve();
    s.content = next;
    return {};
  });
  const get = vi.fn(async () => {
    if (!s.content) throw Object.assign(new Error("none"), { errcode: "M_NOT_FOUND" });
    return s.content;
  });
  const client = {
    getUserId: () => "@me:hs",
    http: { authedRequest: get },
    setAccountDataRaw: (_type: string, next: Record<string, unknown>) => put(next),
  } as unknown as MatrixClient;
  return { s, put, get, client };
}

afterEach(() => void vi.useRealTimers());

describe("ignoring people", () => {
  it("keeps both of two people ignored at once, before any sync", async () => {
    const { s, client } = server(null);
    await Promise.all([setIgnored(client, "@bob:hs", true), setIgnored(client, "@charlie:hs", true)]);
    expect(s.content).toEqual({ ignored_users: { "@bob:hs": {}, "@charlie:hs": {} } });
  });

  it("changes only that person, starting from what the server has", async () => {
    const { s, put, client } = server({ ignored_users: { "@a:hs": { since: 1 }, "@b:hs": {} }, other: true });
    await setIgnored(client, "@b:hs", false);
    expect(s.content).toEqual({ ignored_users: { "@a:hs": { since: 1 } }, other: true });
    await setIgnored(client, "@a:hs", true);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("fails if the server is too slow, and lets no late write undo a later one", async () => {
    vi.useFakeTimers();
    const { s, put, client } = server({});
    let finish = () => {};
    put.mockImplementationOnce((next) => new Promise((r) => (finish = () => ((s.content = next), r({})))));
    const bob = setIgnored(client, "@bob:hs", true);
    const bobFails = expect(bob).rejects.toThrow(Unconfirmed);
    await vi.advanceTimersByTimeAsync(IGNORE_WAIT_MS);
    await bobFails;
    // Bob's is still with the server: this one waits, gives up, and is never sent.
    const charlie = expect(setIgnored(client, "@charlie:hs", true)).rejects.toThrow("too long");
    await vi.advanceTimersByTimeAsync(IGNORE_WAIT_MS);
    await charlie;
    const dana = setIgnored(client, "@dana:hs", true);
    finish();
    await dana;
    expect(put).toHaveBeenCalledTimes(2);
    expect(s.content).toEqual({ ignored_users: { "@bob:hs": {}, "@dana:hs": {} } });
  });

  it("goes on after a change that failed", async () => {
    const { s, put, client } = server({});
    put.mockRejectedValueOnce(new Error("offline"));
    const first = setIgnored(client, "@bob:hs", true);
    const second = setIgnored(client, "@charlie:hs", true);
    await expect(first).rejects.toThrow("offline");
    await second;
    expect(s.content).toEqual({ ignored_users: { "@charlie:hs": {} } });
  });
});
