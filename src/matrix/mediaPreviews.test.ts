import { EventEmitter } from "events";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountConfig, chooseMedia, mediaShows, merged, resolveConfig, saveMediaPreviewConfig, useMediaShows } from "./mediaPreviews";

afterEach(cleanup);

const TYPE = "m.media_preview_config";
const EARLIER = "io.element.msc4278.media_preview_config";
type Data = Record<string, object>;

const holder = (data: Data) => ({ getAccountData: (t: string) => (data[t] ? { getContent: () => data[t] } : undefined) });
const account = (data: Data = {}, me = "@me:hs") => Object.assign(new EventEmitter(), holder(data), { getUserId: () => me }) as unknown as MatrixClient;
const room = (join_rule?: string, data: Data = {}) =>
  ({ ...holder(data), currentState: { getStateEvents: () => (join_rule ? { getContent: () => ({ join_rule }) } : null) } }) as unknown as Room;

describe("the media preview setting", () => {
  it("is on unless set, and off for a value it doesn't know", () => {
    expect(resolveConfig([undefined])).toEqual({ media_previews: "on", invite_avatars: "on" });
    expect(resolveConfig([{ media_previews: "sometimes", invite_avatars: null }])).toEqual({ media_previews: "off", invite_avatars: "off" });
  });

  it("takes each property from the room, then the account", () => {
    const client = account({ [TYPE]: { media_previews: "off", invite_avatars: "off" } });
    expect(mediaShows(client, room("public"))).toBe(false);
    expect(mediaShows(client, room("public", { [TYPE]: { media_previews: "on" } }))).toBe(true);
    // A room's setting for something else leaves this one to the account.
    expect(mediaShows(client, room("public", { [TYPE]: { invite_avatars: "on" } }))).toBe(false);
  });

  it("reads Element's earlier name, the spec's first", () => {
    expect(accountConfig(account({ [EARLIER]: { media_previews: "off" } })).media_previews).toBe("off");
    expect(accountConfig(account({ [EARLIER]: { media_previews: "off" }, [TYPE]: { media_previews: "private" } })).media_previews).toBe("private");
  });

  it("set to private, shows media only where a join rule keeps the room private", () => {
    const client = account({ [TYPE]: { media_previews: "private" } });
    for (const rule of ["invite", "knock", "restricted", "knock_restricted"]) expect(mediaShows(client, room(rule))).toBe(true);
    for (const rule of ["public", "something", undefined]) expect(mediaShows(client, room(rule))).toBe(false);
  });

  it("follows a change that sync brings, and your choice for one message over it", () => {
    const data: Data = {};
    const client = account(data);
    const { result } = renderHook(() => useMediaShows(client, room("invite"), "$one"));
    expect(result.current).toBe(true);
    act(() => {
      data[TYPE] = { media_previews: "off" };
      (client as unknown as EventEmitter).emit("accountData", { getType: () => TYPE, getContent: () => data[TYPE] });
    });
    expect(result.current).toBe(false);
    act(() => chooseMedia(client, "$one", true));
    expect(result.current).toBe(true);
    expect(JSON.parse(localStorage.getItem("aether.mediaChoices")!)).toEqual([["@me:hs $one", true]]);
    // Someone else signed in here has a choice of their own.
    expect(renderHook(() => useMediaShows(account({ [TYPE]: { media_previews: "off" } }, "@you:hs"), room("invite"), "$one")).result.current).toBe(false);
  });

  it("follows a choice made in another tab, and keeps one that couldn't be stored", () => {
    const client = account();
    const { result } = renderHook(() => useMediaShows(client, room("invite"), "$two"));
    act(() => {
      localStorage.setItem("aether.mediaChoices", JSON.stringify([["@me:hs $two", false]]));
      window.dispatchEvent(new StorageEvent("storage", { key: "aether.mediaChoices" }));
    });
    expect(result.current).toBe(false);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    act(() => chooseMedia(client, "$two", true));
    act(() => chooseMedia(client, "$three", false));
    expect(result.current).toBe(true);
    full.mockRestore();
  });

  it("follows an app that knows only the earlier name when it changes the setting later", () => {
    const both = { "io.github.fantashley.aether.saved_as_both": { media_previews: "on", invite_avatars: "off" } };
    const now = { media_previews: "on", invite_avatars: "off", ...both };
    expect(merged(now, { media_previews: "off", invite_avatars: "off" })).toMatchObject({ media_previews: "off", invite_avatars: "off" });
    // Not to show more: which of the two is newer can't be told.
    expect(merged({ ...now, media_previews: "off", "io.github.fantashley.aether.saved_as_both": { media_previews: "off" } }, { media_previews: "on" })).toMatchObject({ media_previews: "off" });
    // The spec's name was changed since, by an app that knows only that one.
    expect(merged({ ...now, media_previews: "private" }, { media_previews: "on" })).toMatchObject({ media_previews: "private" });
    // Never saved by Aether: the spec's name comes first.
    expect(merged({ media_previews: "on" }, { media_previews: "off" })).toMatchObject({ media_previews: "on" });
  });

  const writableAccount = (server: Data) =>
    Object.assign(account({}), {
      http: { authedRequest: async (_: string, path: string) => server[path.split("/").pop()!] },
      setAccountDataRaw: async (type: string, content: object) => {
        server[type] = content;
      },
    });

  it("keeps previews off when an avatar change creates the newer setting", async () => {
    const server: Data = { [EARLIER]: { media_previews: "off", custom: "old" } };
    await saveMediaPreviewConfig(writableAccount(server), { invite_avatars: "off" });
    expect(server[TYPE]).toMatchObject({ media_previews: "off", invite_avatars: "off" });
    expect(server[TYPE]).not.toHaveProperty("custom");
    expect(server[EARLIER]).toEqual({ media_previews: "off", invite_avatars: "off", custom: "old" });
  });

  it("honors a later stricter choice under the earlier name after saving matching settings", async () => {
    for (const now of [undefined, { media_previews: "private" }]) {
      const server: Data = { [EARLIER]: { media_previews: "private" } };
      if (now) server[TYPE] = now;
      await saveMediaPreviewConfig(writableAccount(server), { invite_avatars: "off" });
      expect(server[TYPE]).toMatchObject({ media_previews: "private" });
      server[EARLIER] = { media_previews: "off" };
      expect(accountConfig(account(server)).media_previews).toBe("off");
    }
  });

  it("leaves each app's other preferences alone when changing invite avatars", async () => {
    const server: Data = {
      [TYPE]: { media_previews: "on", custom: "new" },
      [EARLIER]: { media_previews: "off", custom: "old" },
    };
    const client = writableAccount(server);
    await saveMediaPreviewConfig(client, { invite_avatars: "off" });
    expect(server[EARLIER]).toEqual({ media_previews: "off", invite_avatars: "off", custom: "old" });
    expect(server[TYPE]).toMatchObject({ media_previews: "on", invite_avatars: "off", custom: "new" });
    await saveMediaPreviewConfig(client, { media_previews: "private" });
    for (const type of [EARLIER, TYPE]) expect(server[type]).toMatchObject({ media_previews: "private", invite_avatars: "off" });
  });

  it("follows changes made here at once, until sync brings the last, or it can't be saved", async () => {
    const data: Data = {};
    const server: Data = {};
    let fail = false;
    const client = Object.assign(account(data), {
      http: { authedRequest: async (_: string, path: string) => server[decodeURIComponent(path.split("/").pop()!)] ?? {} },
      setAccountDataRaw: async (type: string, content: object) => {
        if (fail) throw new Error("offline");
        server[type] = content;
      },
    }) as unknown as MatrixClient;
    const sync = (content: object) =>
      act(() => {
        data[TYPE] = content;
        (client as unknown as EventEmitter).emit("accountData", { getType: () => TYPE, getContent: () => content });
      });
    const save = (patch: object) => act(async () => void (await saveMediaPreviewConfig(client, patch).catch(() => {})));
    const { result } = renderHook(() => useMediaShows(client, room("invite"), "$four"));

    let both!: Promise<unknown>;
    act(() => void (both = Promise.all([saveMediaPreviewConfig(client, { invite_avatars: "off" }), saveMediaPreviewConfig(client, { media_previews: "off" })])));
    expect(result.current).toBe(false);
    await act(async () => void (await both));
    expect(server[TYPE]).toMatchObject({ media_previews: "off", invite_avatars: "off" });
    // Only the first, late: the second still counts.
    sync({ invite_avatars: "off" });
    await act(async () => {});
    expect(result.current).toBe(false);
    // One that can't be saved doesn't take back those that were.
    fail = true;
    await save({ media_previews: "on" });
    expect(result.current).toBe(false);
    sync(server[TYPE]);
    expect(result.current).toBe(false);
    // Now changed elsewhere.
    sync({ media_previews: "on" });
    expect(result.current).toBe(true);
    await save({ media_previews: "off" });
    expect(result.current).toBe(true);
    // Changed back elsewhere before sync brought what was saved here, which it then never does.
    fail = false;
    const before = (server[TYPE] = { media_previews: "off" });
    sync(before);
    await save({ media_previews: "on" });
    expect(result.current).toBe(true);
    server[TYPE] = before;
    sync(before);
    await act(async () => {});
    expect(result.current).toBe(false);
  });
});
