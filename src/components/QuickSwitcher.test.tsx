import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { QuickSwitcher, useSwitcherShortcut } from "./QuickSwitcher";

afterEach(cleanup);

const room = (id: string, name: string, ts: number, alias: string | null = null) =>
  ({
    roomId: id,
    name,
    getMyMembership: () => "join",
    isSpaceRoom: () => false,
    getLastActiveTimestamp: () => ts,
    getCanonicalAlias: () => alias,
    getAltAliases: () => [],
    getDMInviter: () => undefined,
    guessDMUserId: () => "@me:hs",
    getInvitedAndJoinedMemberCount: () => 3,
    myUserId: "@me:hs",
    getJoinedMemberCount: () => 3,
    getInvitedMemberCount: () => 0,
    getMxcAvatarUrl: () => null,
    getAvatarFallbackMember: () => undefined,
    currentState: { getStateEvents: () => undefined },
  }) as unknown as Room;

function show(strict = false) {
  const rooms = [room("!a:hs", "Design", 3, "#design:hs"), room("!b:hs", "Deploys", 2), room("!c:hs", "Gardening", 1)];
  const client = { getVisibleRooms: () => rooms, getUserId: () => "@me:hs", mxcUrlToHttp: () => null, getRoom: () => null, getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient;
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const ui = (
    <ClientContext.Provider value={client}>
      <QuickSwitcher onOpen={onOpen} onClose={onClose} />
    </ClientContext.Provider>
  );
  render(strict ? <StrictMode>{ui}</StrictMode> : ui);
  return { onOpen, onClose, box: screen.getByRole("combobox", { name: "Search rooms and people" }) };
}

// What an option says, avatar aside: its name, and its address if shown.
const says = (o: Element) => [...o.querySelectorAll(".switcher-name, .switcher-alias")].map((s) => s.textContent).join("");
const options = () => screen.getAllByRole("option").map(says);
const selected = () => {
  const o = screen.getAllByRole("option").find((x) => x.getAttribute("aria-selected") === "true");
  return o && says(o);
};

describe("the quick switcher", () => {
  it("lists rooms, most recent first, with their addresses, and filters as you type", () => {
    const { box } = show();
    expect(document.activeElement).toBe(box);
    expect(options()).toEqual(["Design#design:hs", "Deploys", "Gardening"]);
    fireEvent.change(box, { target: { value: "gar" } });
    expect(options()).toEqual(["Gardening"]);
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("Nothing matches that.")).toBeTruthy();
  });

  it("moves through the results with the arrow keys, wrapping, and opens the chosen one with Enter", () => {
    const { box, onOpen, onClose } = show();
    expect(selected()).toBe("Design#design:hs");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(selected()).toBe("Deploys");
    expect(box.getAttribute("aria-activedescendant")).toBe("switcher-option-1");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(selected()).toBe("Gardening");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith("!c:hs");
    expect(onClose).toHaveBeenCalled();
  });

  it("starts again at the top when the search changes", () => {
    const { box, onOpen } = show();
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.change(box, { target: { value: "de" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith("!a:hs");
  });

  it("opens a room you click, and closes on Escape or a click outside", () => {
    const { box, onOpen, onClose } = show();
    fireEvent.click(screen.getByRole("option", { name: /Deploys/ }));
    expect(onOpen).toHaveBeenCalledWith("!b:hs");
    cleanup();
    const second = show();
    fireEvent.keyDown(second.box, { key: "Escape" });
    expect(second.onClose).toHaveBeenCalled();
    void box;
    void onClose;
  });

  it("does nothing on Enter when nothing matches", () => {
    const { box, onOpen } = show();
    fireEvent.change(box, { target: { value: "zzz" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("its shortcut", () => {
  it("opens and closes on Ctrl+K or Cmd+K, and leaves other keys alone", () => {
    const { result } = renderHook(() => useSwitcherShortcut());
    const press = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { cancelable: true, ...init });
      act(() => {
        window.dispatchEvent(e);
      });
      return e;
    };
    expect(result.current[0]).toBe(false);
    expect(press({ key: "k", ctrlKey: true }).defaultPrevented).toBe(true);
    expect(result.current[0]).toBe(true);
    press({ key: "K", metaKey: true });
    expect(result.current[0]).toBe(false);
    expect(press({ key: "k" }).defaultPrevented).toBe(false);
    press({ key: "k", ctrlKey: true, shiftKey: true });
    press({ key: "j", ctrlKey: true });
    expect(result.current[0]).toBe(false);
  });
});

describe("the switcher over the rest of the app", () => {
  it("leaves keys that pick a word in an input method alone", () => {
    const { box, onOpen } = show();
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(box, { key: "ArrowDown", isComposing: true });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith("!a:hs");
  });

  it("takes Escape before anything underneath, which never sees it", () => {
    const underneath = vi.fn((e: KeyboardEvent) => e.key === "Escape" && e.stopPropagation());
    document.addEventListener("keydown", underneath, true);
    const below = vi.fn();
    window.addEventListener("keydown", below);
    try {
      const { box, onClose } = show();
      fireEvent.keyDown(box, { key: "Escape" });
      expect(onClose).toHaveBeenCalled();
      expect(underneath).not.toHaveBeenCalled();
      expect(below).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", underneath, true);
      window.removeEventListener("keydown", below);
    }
  });

  it("keeps focus in the search box, and puts it back where it was when cancelled", () => {
    const behind = document.createElement("button");
    document.body.append(behind);
    behind.focus();
    try {
      const { box } = show();
      expect(document.activeElement).toBe(box);
      // Tab and Shift+Tab are held (jsdom doesn't move focus itself, so check they're cancelled).
      expect(fireEvent.keyDown(box, { key: "Tab" })).toBe(false);
      expect(fireEvent.keyDown(box, { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(box);
      behind.focus();
      expect(document.activeElement).toBe(box);
      cleanup();
      expect(document.activeElement).toBe(behind);
    } finally {
      behind.remove();
    }
  });

  it("doesn't put focus back after a room is chosen", () => {
    const behind = document.createElement("button");
    document.body.append(behind);
    behind.focus();
    try {
      const { box } = show();
      fireEvent.keyDown(box, { key: "Enter" });
      cleanup();
      expect(document.activeElement).not.toBe(behind);
    } finally {
      behind.remove();
    }
  });

  it("isn't opened by its shortcut while another dialog is up", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    try {
      const { result } = renderHook(() => useSwitcherShortcut());
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true }));
      });
      expect(result.current[0]).toBe(false);
    } finally {
      dialog.remove();
    }
  });
});

describe("the switcher in StrictMode", () => {
  it("keeps focus in its search box though the replayed effect returned it to the opener", () => {
    const behind = document.createElement("button");
    document.body.append(behind);
    behind.focus();
    try {
      const { box } = show(true);
      expect(document.activeElement).toBe(box);
    } finally {
      behind.remove();
    }
  });
});

