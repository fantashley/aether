import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { act, renderHook } from "@testing-library/react";
import type { MatrixClient, MatrixEvent } from "matrix-js-sdk";
import { REFRESH_DELAY_MS, RETRY_MS, refreshProfile, removeProfilePicture, saveDisplayName, saveProfilePicture, useOwnProfile } from "./profile";

vi.mock("./media", async (actual) => ({ ...(await actual<typeof import("./media")>()), uploadFile: vi.fn(async () => "mxc://hs/new") }));

afterEach(() => vi.useRealTimers());

/** A client whose profile reads can be held, and answered in any order. */
export function fakeClient(server: Record<string, unknown> = { displayname: "Ash", avatar_url: "mxc://hs/a" }, user: unknown = null) {
  const held: { resolve(v: Record<string, unknown>): void; reject(e: Error): void }[] = [];
  let hold = false;
  const client = Object.assign(new EventEmitter(), {
    server,
    getUserId: () => "@me:hs",
    getUser: () => user,
    getProfileInfo: vi.fn(() => (hold ? new Promise<Record<string, unknown>>((resolve, reject) => held.push({ resolve, reject })) : Promise.resolve({ ...client.server }))),
    setDisplayName: vi.fn(async (name: string) => {
      client.server = { ...client.server, displayname: name };
      return {};
    }),
    setAvatarUrl: vi.fn(async (url: string) => {
      client.server = { ...client.server, avatar_url: url };
      return {};
    }),
  });
  return { client, held, holdReads: (on: boolean) => (hold = on) };
}

const member = (stateKey: string) => ({ getType: () => "m.room.member", getStateKey: () => stateKey }) as unknown as MatrixEvent;

describe("your profile", () => {
  it("starts from what sync knows, then the server's", async () => {
    const { client } = fakeClient({ displayname: "Ashley", avatar_url: "mxc://hs/b" }, { displayName: "Ash", avatarUrl: "" });
    const { result } = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    expect(result.current).toEqual({ displayName: "Ash", avatarUrl: null });
    await act(async () => {});
    expect(result.current).toEqual({ displayName: "Ashley", avatarUrl: "mxc://hs/b" });
  });

  it("shows a save everywhere at once, since the SDK doesn't announce it", async () => {
    const { client } = fakeClient();
    const a = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    const b = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    await act(async () => {});
    await act(() => saveDisplayName(client as unknown as MatrixClient, "Ashley"));
    expect(a.result.current.displayName).toBe("Ashley");
    expect(b.result.current.displayName).toBe("Ashley");
    await act(() => saveProfilePicture(client as unknown as MatrixClient, new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "me.png", { type: "image/png" })));
    expect(a.result.current.avatarUrl).toBe("mxc://hs/new");
    await act(() => removeProfilePicture(client as unknown as MatrixClient));
    expect(b.result.current.avatarUrl).toBeNull();
  });

  it("doesn't let a read begun before a save overwrite it", async () => {
    const { client, held, holdReads } = fakeClient();
    holdReads(true);
    const { result } = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    expect(held).toHaveLength(1);
    holdReads(false);
    await act(() => saveDisplayName(client as unknown as MatrixClient, "Ashley"));
    await act(async () => held[0].resolve({ displayname: "Ash" }));
    expect(result.current.displayName).toBe("Ashley");
  });

  it("lets only the newest read land", async () => {
    const { client, held, holdReads } = fakeClient();
    holdReads(true);
    const { result } = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    void refreshProfile(client as unknown as MatrixClient);
    await act(async () => held[1].resolve({ displayname: "Newer" }));
    await act(async () => held[0].resolve({ displayname: "Older" }));
    expect(result.current.displayName).toBe("Newer");
  });

  it("reads it again when your member events change (another device's change), once for many rooms", async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const { result } = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    await act(async () => {});
    client.server = { displayname: "From my phone" };
    act(() => {
      for (let i = 0; i < 5; i++) client.emit("RoomState.events", member("@me:hs"));
      client.emit("RoomState.events", member("@other:hs"));
    });
    await act(async () => vi.advanceTimersByTime(REFRESH_DELAY_MS));
    expect(result.current.displayName).toBe("From my phone");
    expect(client.getProfileInfo).toHaveBeenCalledTimes(2);
  });

  it("tries again later when reading the profile fails, while it's shown", async () => {
    vi.useFakeTimers();
    const { client } = fakeClient({ displayname: "Ashley" });
    client.getProfileInfo.mockRejectedValueOnce(new Error("offline"));
    const { result, unmount } = renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    await act(async () => {});
    expect(result.current.displayName).toBeNull();
    await act(async () => vi.advanceTimersByTime(RETRY_MS));
    expect(result.current.displayName).toBe("Ashley");
    // Not once nothing shows it.
    client.getProfileInfo.mockRejectedValueOnce(new Error("offline"));
    await act(() => refreshProfile(client as unknown as MatrixClient));
    unmount();
    const calls = client.getProfileInfo.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(RETRY_MS * 2));
    expect(client.getProfileInfo).toHaveBeenCalledTimes(calls);
  });

  it("drops a waiting retry once a newer read starts", async () => {
    vi.useFakeTimers();
    const { client } = fakeClient({ displayname: "Ashley" });
    client.getProfileInfo.mockRejectedValueOnce(new Error("offline"));
    renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    await act(async () => {});
    await act(() => refreshProfile(client as unknown as MatrixClient));
    const calls = client.getProfileInfo.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(RETRY_MS * 2));
    expect(client.getProfileInfo).toHaveBeenCalledTimes(calls);
  });

  it("keeps the name, trimmed, and refuses an empty or overlong one", async () => {
    const { client } = fakeClient();
    await saveDisplayName(client as unknown as MatrixClient, "  Ashley  ");
    expect(client.setDisplayName).toHaveBeenCalledWith("Ashley");
    await expect(saveDisplayName(client as unknown as MatrixClient, "   ")).rejects.toThrow("Enter a name.");
    await expect(saveDisplayName(client as unknown as MatrixClient, "x".repeat(257))).rejects.toThrow("256 characters");
    expect(client.setDisplayName).toHaveBeenCalledTimes(1);
  });

  it("refuses pictures that aren't safe images, or are too big", async () => {
    const { client } = fakeClient();
    await expect(saveProfilePicture(client as unknown as MatrixClient, new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "me.svg", { type: "image/svg+xml" }))).rejects.toThrow("Pick a PNG");
    const big = new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "big.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
    await expect(saveProfilePicture(client as unknown as MatrixClient, big)).rejects.toThrow("10 MB");
    expect(client.setAvatarUrl).not.toHaveBeenCalled();
  });
});
