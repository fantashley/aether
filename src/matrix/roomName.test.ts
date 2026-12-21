import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { resetRoomNames, roomDisplayName } from "./roomName";

const room = (name: string, member?: { rawDisplayName: string }) =>
  ({ name, getMember: (id: string) => (id === name ? member ?? null : null) }) as unknown as Room;

function client(profile: () => Promise<{ displayname?: unknown }>) {
  return { getProfileInfo: vi.fn(profile) } as unknown as MatrixClient & { getProfileInfo: ReturnType<typeof vi.fn> };
}

beforeEach(() => resetRoomNames());

describe("room display names", () => {
  it("leaves ordinary room names alone, asking nobody", () => {
    const c = client(async () => ({}));
    expect(roomDisplayName(c, room("Lounge"))).toBe("Lounge");
    expect(roomDisplayName(c, room("@a:hs and 2 others"))).toBe("@a:hs and 2 others");
    expect(c.getProfileInfo).not.toHaveBeenCalled();
  });

  it("uses the member's display name when the member is loaded", () => {
    const c = client(async () => ({}));
    expect(roomDisplayName(c, room("@friend:hs.example", { rawDisplayName: "Friend" }))).toBe("Friend");
    expect(c.getProfileInfo).not.toHaveBeenCalled();
  });

  it("otherwise looks up their profile once, and uses it when it arrives", async () => {
    const c = client(async () => ({ displayname: " Friend " }));
    const r = room("@friend:hs.example");
    expect(roomDisplayName(c, r)).toBe("@friend:hs.example");
    expect(roomDisplayName(c, r)).toBe("@friend:hs.example");
    await vi.waitFor(() => expect(roomDisplayName(c, r)).toBe("Friend"));
    expect(c.getProfileInfo).toHaveBeenCalledTimes(1);
    expect(c.getProfileInfo).toHaveBeenCalledWith("@friend:hs.example", "displayname");
  });

  it("keeps the ID when there's no profile name, without asking again", async () => {
    const c = client(async () => {
      throw new Error("M_NOT_FOUND");
    });
    const r = room("@ghost:hs.example");
    roomDisplayName(c, r);
    await Promise.resolve();
    await Promise.resolve();
    expect(roomDisplayName(c, r)).toBe("@ghost:hs.example");
    expect(c.getProfileInfo).toHaveBeenCalledTimes(1);
    const blank = client(async () => ({ displayname: "  " }));
    const b = room("@blank:hs.example");
    roomDisplayName(blank, b);
    await vi.waitFor(() => expect(blank.getProfileInfo).toHaveBeenCalled());
    await Promise.resolve();
    expect(roomDisplayName(blank, b)).toBe("@blank:hs.example");
  });
});
