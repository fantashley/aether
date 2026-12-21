import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { NavigateContext } from "./navigate";

vi.mock("../matrix/rooms", async (actual) => ({
  ...(await actual<typeof import("../matrix/rooms")>()),
  startDm: vi.fn(async () => "!dm:hs"),
}));
vi.mock("../matrix/events", async (actual) => ({
  ...(await actual<typeof import("../matrix/events")>()),
  memberColorSlot: () => 1,
}));
vi.mock("./Avatar", () => ({ Avatar: ({ name }: { name: string }) => <span>{name[0]}</span> }));
const rooms = await import("../matrix/rooms");
const { PersonPanel } = await import("./PersonPanel");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function show(
  opts: { userId?: string; verified?: boolean; sessions?: number; crypto?: boolean; onBack?: () => void; membership?: string } = {},
) {
  const userId = opts.userId ?? "@bob:hs";
  const crypto = {
    getUserVerificationStatus: vi.fn(async () => ({ isCrossSigningVerified: () => opts.verified ?? false })),
    getUserDeviceInfo: vi.fn(async () => new Map([[userId, new Map(Array.from({ length: opts.sessions ?? 2 }, (_, i) => [`D${i}`, {}]))]])),
  };
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getCrypto: () => (opts.crypto === false ? undefined : crypto),
  }) as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    getJoinedMemberCount: () => 3,
    getMember: (id: string) =>
      id === "@bob:hs" ? { name: "Bob", powerLevel: 50, membership: opts.membership ?? "join", getMxcAvatarUrl: () => null } : null,
  } as unknown as Room;
  const navigate = vi.fn();
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <NavigateContext.Provider value={navigate}>
        <PersonPanel room={room} userId={userId} onClose={onClose} onBack={opts.onBack} />
      </NavigateContext.Provider>
    </ClientContext.Provider>,
  );
  return { navigate, onClose };
}

describe("a person's details", () => {
  it("shows who they are, their role here, and whether they're verified", async () => {
    show({ verified: true, sessions: 3 });
    expect(screen.getByRole("heading", { name: "Bob" })).toBeTruthy();
    expect(screen.getByText("@bob:hs")).toBeTruthy();
    expect(screen.getByText("Moderator")).toBeTruthy();
    expect(await screen.findByText("Verified")).toBeTruthy();
    expect(screen.getByText("3 sessions")).toBeTruthy();
  });

  it("says so when they aren't verified, and leaves trust out without encryption", async () => {
    show();
    expect(await screen.findByText("Not verified")).toBeTruthy();
    cleanup();
    show({ crypto: false });
    await act(async () => {});
    expect(screen.queryByText(/verified/i)).toBeNull();
  });

  it("opens a 1:1 with them through the app", async () => {
    const { navigate, onClose } = show();
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    await act(async () => {});
    expect(rooms.startDm).toHaveBeenCalledWith(expect.anything(), "@bob:hs");
    expect(onClose).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ roomId: "!dm:hs" });
  });

  it("offers no Message to yourself, and shows someone not in the room", async () => {
    show({ userId: "@me:hs" });
    expect(screen.queryByRole("button", { name: "Message" })).toBeNull();
    expect(screen.getByText("Not in this room")).toBeTruthy();
  });

  it("gives a role only while they're in the room", () => {
    for (const [membership, text] of [
      ["invite", "Invited"],
      ["leave", "Not in this room"],
      ["ban", "Banned"],
    ]) {
      show({ membership });
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByText("Moderator")).toBeNull();
      cleanup();
    }
  });

  it("copies a link to them, and goes back to People when opened from there", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const onBack = vi.fn();
    show({ onBack });
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith("https://matrix.to/#/%40bob%3Ahs");
    expect(screen.getByText("Link copied.")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
