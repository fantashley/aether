import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Unconfirmed } from "../matrix/ignore";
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

// Your ignore list, as the fake client's account data has it.
let ignoredList: string[] = [];
const setIgnoredUsers = vi.fn(async (list: string[]) => {
  ignoredList = list;
  return {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  ignoredList = [];
});

function show(
  opts: {
    userId?: string;
    verified?: boolean;
    sessions?: number;
    crypto?: boolean;
    onBack?: () => void;
    membership?: string;
    /** Your level here, Bob's, and the room's power levels. */
    myLevel?: number;
    bobLevel?: number;
    levels?: Record<string, unknown>;
    /** The room's create event: its version, sender and other creators. */
    create?: { version: string; sender: string; additional?: string[] };
    fail?: boolean;
  } = {},
) {
  const userId = opts.userId ?? "@bob:hs";
  const crypto = {
    getUserVerificationStatus: vi.fn(async () => ({ isCrossSigningVerified: () => opts.verified ?? false })),
    getUserDeviceInfo: vi.fn(async () => new Map([[userId, new Map(Array.from({ length: opts.sessions ?? 2 }, (_, i) => [`D${i}`, {}]))]])),
  };
  const act_ = () => vi.fn(async () => (opts.fail ? Promise.reject(new Error("no")) : {}));
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getIgnoredUsers: () => ignoredList,
    isUserIgnored: (u: string) => ignoredList.includes(u),
    http: { authedRequest: async () => ({ ignored_users: Object.fromEntries(ignoredList.map((u) => [u, {}])) }) },
    setAccountDataRaw: (_type: string, c: { ignored_users: object }) => setIgnoredUsers(Object.keys(c.ignored_users)),
    getCrypto: () => (opts.crypto === false ? undefined : crypto),
    kick: act_(),
    ban: act_(),
    unban: act_(),
    setPowerLevel: act_(),
  }) as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    getJoinedMemberCount: () => 3,
    getMyMembership: () => "join",
    currentState: {
      getStateEvents: (type: string) =>
        type === "m.room.power_levels"
          ? opts.levels
            ? { getContent: () => opts.levels }
            : null
          : type === "m.room.create" && opts.create
            ? {
                getSender: () => opts.create!.sender,
                getContent: () => ({ room_version: opts.create!.version, additional_creators: opts.create!.additional }),
              }
            : null,
    },
    getMember: (id: string) =>
      id === "@bob:hs"
        ? { name: "Bob", powerLevel: opts.bobLevel ?? 50, membership: opts.membership ?? "join", getMxcAvatarUrl: () => null }
        : id === "@me:hs"
          ? { name: "Me", powerLevel: opts.myLevel ?? 0, membership: "join", getMxcAvatarUrl: () => null }
          : null,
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
  return { navigate, onClose, client, room, opts };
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
    cleanup();
    show({ userId: "@carol:hs" });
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

  describe("moderation", () => {
    it("is offered only as your level allows: nothing to a member, nothing over someone above you", () => {
      show({ myLevel: 0 });
      expect(screen.queryByRole("region", { name: "Moderation" })).toBeNull();
      cleanup();
      show({ myLevel: 50, bobLevel: 50 });
      expect(screen.queryByRole("region", { name: "Moderation" })).toBeNull();
      cleanup();
      // An admin over a moderator: everything.
      show({ myLevel: 100, bobLevel: 50 });
      expect(screen.getByRole("button", { name: "Remove…" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Ban…" })).toBeTruthy();
      expect(screen.getByRole("combobox", { name: "Role" })).toBeTruthy();
      cleanup();
      // A room where banning takes more than a moderator has.
      show({ myLevel: 50, bobLevel: 0, levels: { ban: 75, kick: 50, events: { "m.room.power_levels": 100 } } });
      expect(screen.getByRole("button", { name: "Remove…" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Ban…" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Role" })).toBeNull();
    });

    it("asks before removing, with a reason, then says it's done", async () => {
      const { client } = show({ myLevel: 100, bobLevel: 0 });
      fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
      expect(screen.getByRole("dialog", { name: "Remove Bob?" })).toBeTruthy();
      fireEvent.change(screen.getByRole("textbox", { name: /Reason/ }), { target: { value: " spam " } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
      expect(client.kick).toHaveBeenCalledWith("!r", "@bob:hs", "spam");
      expect(screen.queryByRole("dialog", { name: "Remove Bob?" })).toBeNull();
      expect(screen.getByRole("status").textContent).toBe("Removed Bob.");
    });

    it("bans without a reason, and Escape cancels without closing the details", async () => {
      const { client, onClose } = show({ myLevel: 100, bobLevel: 0 });
      fireEvent.click(screen.getByRole("button", { name: "Ban…" }));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Ban Bob?" })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Ban…" }));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ban" })));
      expect(client.ban).toHaveBeenCalledWith("!r", "@bob:hs", undefined);
    });

    it("keeps the dialog open with the error when it fails", async () => {
      const { client } = show({ myLevel: 100, bobLevel: 0, fail: true });
      fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
      expect(client.kick).toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "Remove Bob?" })).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toBe("Couldn't remove them. Try again.");
    });

    it("unbans someone banned, rather than removing them", async () => {
      const { client } = show({ myLevel: 100, bobLevel: 0, membership: "ban" });
      expect(screen.queryByRole("button", { name: "Remove…" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Ban…" })).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unban" })));
      expect(client.unban).toHaveBeenCalledWith("!r", "@bob:hs");
    });

    it("changes a role below yours at once, and asks before one equal to yours", async () => {
      const { client } = show({ myLevel: 100, bobLevel: 0 });
      const role = screen.getByRole("combobox", { name: "Role" }) as HTMLSelectElement;
      expect([...role.options].map((o) => o.textContent)).toEqual(["Member", "Moderator", "Admin"]);
      await act(async () => fireEvent.change(role, { target: { value: "50" } }));
      expect(client.setPowerLevel).toHaveBeenCalledWith("!r", "@bob:hs", 50);
      vi.mocked(client.setPowerLevel).mockClear();
      await act(async () => fireEvent.change(role, { target: { value: "100" } }));
      expect(client.setPowerLevel).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "Make Bob Admin?" })).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Change role" })));
      expect(client.setPowerLevel).toHaveBeenCalledWith("!r", "@bob:hs", 100);
    });

    it("lets you lower your own role, asking first, but never raise it", async () => {
      const { client } = show({ userId: "@me:hs", myLevel: 50 });
      const role = screen.getByRole("combobox", { name: "Role" }) as HTMLSelectElement;
      expect([...role.options].map((o) => o.textContent)).toEqual(["Member", "Moderator"]);
      expect(screen.queryByRole("button", { name: "Remove…" })).toBeNull();
      await act(async () => fireEvent.change(role, { target: { value: "0" } }));
      expect(screen.getByRole("dialog", { name: "Make yourself Member?" })).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Change role" })));
      expect(client.setPowerLevel).toHaveBeenCalledWith("!r", "@me:hs", 0);
    });

    it("offers Unban only with both the ban and the kick level (an unban is a leave)", () => {
      show({ myLevel: 50, bobLevel: 0, membership: "ban", levels: { ban: 50, kick: 75 } });
      expect(screen.queryByRole("button", { name: "Unban" })).toBeNull();
      cleanup();
      show({ myLevel: 75, bobLevel: 0, membership: "ban", levels: { ban: 50, kick: 75 } });
      expect(screen.getByRole("button", { name: "Unban" })).toBeTruthy();
    });

    it("offers nothing over a room's creators in newer rooms, even ones not loaded", () => {
      // Carol isn't loaded (no member); she created the room, or is an additional creator.
      show({ userId: "@carol:hs", myLevel: 100, create: { version: "12", sender: "@carol:hs" } });
      expect(screen.queryByRole("region", { name: "Moderation" })).toBeNull();
      cleanup();
      show({ userId: "@carol:hs", myLevel: 100, create: { version: "12", sender: "@dan:hs", additional: ["@carol:hs"] } });
      expect(screen.queryByRole("region", { name: "Moderation" })).toBeNull();
      cleanup();
      // In an older room a creator is just their level.
      show({ userId: "@carol:hs", myLevel: 100, create: { version: "10", sender: "@carol:hs" } });
      expect(screen.getByRole("region", { name: "Moderation" })).toBeTruthy();
    });

    it("follows the room's thresholds as they change", () => {
      const levels: Record<string, unknown> = { ban: 50, kick: 50 };
      const { client, room } = show({ myLevel: 50, bobLevel: 0, levels });
      expect(screen.getByRole("button", { name: "Ban…" })).toBeTruthy();
      levels.ban = 100;
      act(() => {
        (client as unknown as EventEmitter).emit("RoomState.events", { getType: () => "m.room.power_levels" }, { roomId: room.roomId });
      });
      expect(screen.queryByRole("button", { name: "Ban…" })).toBeNull();
      expect(screen.getByRole("button", { name: "Remove…" })).toBeTruthy();
    });

    it("forgets a reason when cancelled", () => {
      show({ myLevel: 100, bobLevel: 0 });
      fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
      fireEvent.change(screen.getByRole("textbox", { name: /Reason/ }), { target: { value: "spam" } });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Ban…" }));
      expect((screen.getByRole("textbox", { name: /Reason/ }) as HTMLInputElement).value).toBe("");
    });

    it("shows a level that isn't a role as it is", () => {
      show({ myLevel: 100, bobLevel: 25 });
      const role = screen.getByRole("combobox", { name: "Role" }) as HTMLSelectElement;
      expect([...role.options].map((o) => o.textContent)).toEqual(["Member", "Custom (25)", "Moderator", "Admin"]);
      expect(role.value).toBe("25");
    });
  });
});

describe("ignoring a person", () => {
  it("asks first, then adds them to your list, keeping the others", async () => {
    ignoredList = ["@carol:hs"];
    const { client } = show();
    fireEvent.click(screen.getByRole("button", { name: "Ignore" }));
    const dialog = screen.getByRole("dialog", { name: "Ignore Bob?" });
    expect(setIgnoredUsers).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Ignore" })));
    expect(setIgnoredUsers).toHaveBeenCalledWith(["@carol:hs", "@bob:hs"]);
    expect(screen.getByRole("status").textContent).toBe("Ignoring Bob.");
    // The account data comes back from the server: the button follows it.
    await act(async () => {
      (client as unknown as EventEmitter).emit("accountData", { getType: () => "m.ignored_user_list" });
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(screen.getByRole("button", { name: "Unignore" })).toBeTruthy();
  });

  it("unignores without asking, and isn't offered for yourself", async () => {
    ignoredList = ["@bob:hs", "@carol:hs"];
    show();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unignore" })));
    expect(setIgnoredUsers).toHaveBeenCalledWith(["@carol:hs"]);
    cleanup();
    show({ userId: "@me:hs" });
    expect(screen.queryByRole("button", { name: "Ignore" })).toBeNull();
  });

  it("keeps the dialog open with the error when it fails", async () => {
    setIgnoredUsers.mockRejectedValueOnce(new Error("no"));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Ignore" }));
    const dialog = screen.getByRole("dialog", { name: "Ignore Bob?" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Ignore" })));
    expect(within(dialog).getByRole("alert").textContent).toContain("Couldn't ignore them");
    setIgnoredUsers.mockRejectedValueOnce(new Unconfirmed());
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Ignore" })));
    expect(within(dialog).getByRole("alert").textContent).toContain("hasn't confirmed it yet");
  });
});

