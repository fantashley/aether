import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { MIN_SECTION_HEIGHT, MOVABLE, SectionDivider, parseOrder, parsePrefs, stepsPast, useSectionOrder, useSectionPrefs } from "./RoomSections";
import { RoomSection } from "./Sidebar";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

/** A section list 400px tall in full, shown at `shown`px, with its divider. */
function Harness({ shown = 400 }: { shown?: number }) {
  const [prefs, set] = useSectionPrefs();
  const list = useRef<HTMLUListElement>(null);
  const h = prefs.people?.height;
  return (
    <>
      <ul
        ref={(el) => {
          list.current = el;
          if (el) {
            Object.defineProperty(el, "scrollHeight", { configurable: true, value: 400 });
            Object.defineProperty(el, "clientHeight", { configurable: true, value: h ?? shown });
          }
        }}
        data-testid="list"
        data-height={h ?? "auto"}
      />
      <SectionDivider label="People" list={list} height={h} onResize={(height) => set("people", { height })} />
    </>
  );
}
const height = () => screen.getByTestId("list").dataset.height;
const divider = () => screen.getByRole("separator", { name: "Resize People" });

describe("resizing a section", () => {
  it("drags to a height, remembered, never below a row, and back to full height past the end", () => {
    render(<Harness />);
    fireEvent.pointerDown(divider(), { button: 0, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(divider(), { clientY: 350, pointerId: 1 });
    expect(height()).toBe("250");
    fireEvent.pointerMove(divider(), { clientY: 0, pointerId: 1 });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    fireEvent.pointerMove(divider(), { clientY: 900, pointerId: 1 });
    expect(height()).toBe("auto");
    fireEvent.pointerMove(divider(), { clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(height()).toBe("300");
    expect(JSON.parse(localStorage.getItem("aether.sections")!)).toEqual({ people: { height: 300 } });
    cleanup();
    render(<Harness />);
    expect(height()).toBe("300");
  });

  it("resizes from the keyboard, and double-click lets it grow again", () => {
    render(<Harness />);
    fireEvent.keyDown(divider(), { key: "ArrowUp" });
    expect(height()).toBe("376");
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    fireEvent.doubleClick(divider());
    expect(height()).toBe("auto");
    expect(JSON.parse(localStorage.getItem("aether.sections")!)).toEqual({});
  });
});

describe("remembered settings", () => {
  it("keeps only well-formed ones, so nothing stored can hide a section", () => {
    expect(parsePrefs('{"people":{"height":0},"rooms":{"height":"0px","collapsed":"false"},"low":{"height":120,"collapsed":true}}')).toEqual({
      low: { height: 120, collapsed: true },
    });
    expect(parsePrefs('{"favorites":{"height":1e400}}')).toEqual({});
    expect(parsePrefs("[1]")).toEqual({});
    expect(parsePrefs("not json")).toEqual({});
    expect(parsePrefs('{"other":{"collapsed":true}}')).toEqual({});
  });

  it("still resizes when storage refuses to save", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceeded");
    });
    render(<Harness />);
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    vi.restoreAllMocks();
  });

  it("reads out its size as a share of full height", () => {
    render(<Harness />);
    expect(divider().getAttribute("aria-valuenow")).toBe("100");
    expect(divider().getAttribute("aria-valuetext")).toBe("Full height");
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(divider().getAttribute("aria-valuenow")).toBe(String(Math.round((MIN_SECTION_HEIGHT / 400) * 100)));
    expect(divider().getAttribute("aria-valuetext")).toBe(`${MIN_SECTION_HEIGHT} pixels`);
  });
});

describe("collapsing a section", () => {
  function section(
    props: {
      filtering?: boolean;
      collapsed?: boolean;
      sort?: "name";
      onChange?: (c: unknown) => void;
      onMove?: (by: -1 | 1) => void;
      canMoveUp?: boolean;
      canMoveDown?: boolean;
    } = {},
  ) {
    return render(
      <ClientContext.Provider value={{} as MatrixClient}>
        <RoomSection
          group="people"
          items={[]}
          pref={{ collapsed: props.collapsed, sort: props.sort }}
          filtering={!!props.filtering}
          onChange={props.onChange ?? (() => {})}
          onMove={props.onMove}
          canMoveUp={props.canMoveUp}
          canMoveDown={props.canMoveDown}
          selectedId={null}
          onSelect={() => {}}
        />
      </ClientContext.Provider>,
    );
  }

  it("toggles from its heading, and shows everything while filtering", () => {
    const onChange = vi.fn();
    section({ onChange });
    const toggle = screen.getByRole("button", { name: /^People$/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith({ collapsed: true });
    cleanup();
    section({ collapsed: true });
    expect(screen.getByRole("button", { name: /^People$/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list")).toBeNull();
    cleanup();
    section({ collapsed: true, filtering: true });
    expect(screen.getByRole("list")).toBeTruthy();
    expect((screen.getByRole("button", { name: /^People$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("separator")).toBeNull();
  });
});

describe("a section's options", () => {
  function open(props: Parameters<typeof RoomSection>[0]) {
    render(
      <ClientContext.Provider value={{} as MatrixClient}>
        <RoomSection {...props} />
      </ClientContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "People options" }));
  }
  const base = { group: "people" as const, items: [], pref: {}, filtering: false, onChange: () => {}, selectedId: null, onSelect: () => {} };

  it("chooses how it's sorted, showing which is chosen", () => {
    const onChange = vi.fn();
    open({ ...base, onChange });
    expect(screen.getByRole("menuitemradio", { name: /Sort by activity/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Sort A to Z/ }));
    expect(onChange).toHaveBeenCalledWith({ sort: "name" });
    cleanup();
    open({ ...base, pref: { sort: "name" }, onChange });
    expect(screen.getByRole("menuitemradio", { name: /Sort A to Z/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Sort by activity/ }));
    expect(onChange).toHaveBeenLastCalledWith({ sort: undefined });
  });

  it("moves the section, offering only the ways it can go", () => {
    const onMove = vi.fn();
    open({ ...base, onMove, canMoveUp: false, canMoveDown: true });
    expect(screen.queryByRole("menuitem", { name: "Move section up" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move section down" }));
    expect(onMove).toHaveBeenCalledWith(1);
  });
});

describe("section order", () => {
  it("keeps each movable section once, adding any missing at the end", () => {
    expect(parseOrder('["rooms","favorites","rooms","invites","bogus"]')).toEqual(["rooms", "favorites", "people", "low"]);
    expect(parseOrder('["low","people"]')).toEqual(["low", "people", "favorites", "rooms"]);
    expect(parseOrder("nope")).toEqual(MOVABLE);
    expect(parseOrder(null)).toEqual(MOVABLE);
  });

  function Order() {
    const [order, move] = useSectionOrder();
    return (
      <>
        <p data-testid="order">{order.join(",")}</p>
        <button onClick={() => move("rooms", -1)}>rooms up</button>
        <button onClick={() => move("favorites", -1)}>favorites up</button>
      </>
    );
  }

  it("moves a section, keeps Invites on top, and remembers it", () => {
    render(<Order />);
    expect(screen.getByTestId("order").textContent).toBe("invites,favorites,people,rooms,low");
    fireEvent.click(screen.getByText("rooms up"));
    expect(screen.getByTestId("order").textContent).toBe("invites,favorites,rooms,people,low");
    fireEvent.click(screen.getByText("favorites up"));
    expect(screen.getByTestId("order").textContent).toBe("invites,favorites,rooms,people,low");
    cleanup();
    render(<Order />);
    expect(screen.getByTestId("order").textContent).toBe("invites,favorites,rooms,people,low");
  });
});

describe("moving among the sections shown", () => {
  const order = ["invites", "favorites", "people", "rooms", "low"] as const;
  it("steps over sections with nothing to show", () => {
    // No People here (say, in a space): Rooms moves up past Favorites in two steps.
    expect(stepsPast([...order], ["favorites", "rooms", "low"], "rooms", -1)).toBe(2);
    expect(stepsPast([...order], ["favorites", "rooms", "low"], "rooms", 1)).toBe(1);
    expect(stepsPast([...order], ["favorites", "rooms", "low"], "favorites", -1)).toBe(0);
    expect(stepsPast([...order], ["favorites", "rooms", "low"], "low", 1)).toBe(0);
  });
});

describe("a room's menu on a touch screen", () => {
  it("opens when you press and hold the room, not on a tap", () => {
    vi.useFakeTimers();
    try {
      const room = {
        roomId: "!r",
        name: "Lounge",
        tags: {},
        getMyMembership: () => "join",
        getLiveTimeline: () => ({ getEvents: () => [] }),
        getCanonicalAlias: () => null,
        getInvitedAndJoinedMemberCount: () => 3,
        guessDMUserId: () => "",
        getMxcAvatarUrl: () => null,
        getAvatarFallbackMember: () => null,
        getMember: () => null,
        getTags: () => ({}),
        getAccountData: () => null,
        currentState: { getStateEvents: () => null },
      };
      const client = { getRoomPushRule: () => undefined, pushRules: {}, getAccountData: () => undefined, mxcUrlToHttp: () => null, on: () => {}, off: () => {} } as unknown as MatrixClient;
      const onSelect = vi.fn();
      render(
        <ClientContext.Provider value={client}>
          <RoomSection
            group="rooms"
            items={[{ room, unread: 0, highlight: false } as never]}
            pref={{}}
            filtering={false}
            onChange={() => {}}
            selectedId={null}
            onSelect={onSelect}
          />
        </ClientContext.Provider>,
      );
      const row = screen.getByRole("button", { name: /Lounge/ });
      fireEvent.pointerDown(row, { pointerType: "touch", isPrimary: true, clientX: 40, clientY: 60 });
      vi.advanceTimersByTime(200);
      fireEvent.pointerUp(row, { pointerType: "touch" });
      fireEvent.click(row, { detail: 1 });
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.pointerDown(row, { pointerType: "touch", isPrimary: true, clientX: 40, clientY: 60 });
      act(() => vi.advanceTimersByTime(600));
      expect(screen.getByRole("menu", { name: "Lounge options" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Leave…" })).toBeTruthy();
      // A touch menu: no item starts out highlighted.
      expect(document.activeElement).toBe(screen.getByRole("menu", { name: "Lounge options" }));
      // The tap that ends the hold doesn't also open the room.
      fireEvent.pointerUp(row, { pointerType: "touch" });
      fireEvent.click(row, { detail: 1 });
      expect(onSelect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a room's preview", () => {
  it("shows a newer thread reply, marked as one", async () => {
    const { MatrixEvent } = await import("matrix-js-sdk");
    const reply = new MatrixEvent({ type: "m.room.message", event_id: "$t", sender: "@a:x", origin_server_ts: 300, content: { msgtype: "m.text", body: "see thread" } });
    const older = new MatrixEvent({ type: "m.room.message", event_id: "$m", sender: "@a:x", origin_server_ts: 100, content: { msgtype: "m.text", body: "older" } });
    const room = {
      roomId: "!r",
      name: "Lounge",
      tags: {},
      getMyMembership: () => "join",
      getLiveTimeline: () => ({ getEvents: () => [older] }),
      getThreads: () => [{ id: "$root", replyToEvent: reply }],
      getCanonicalAlias: () => null,
      getInvitedAndJoinedMemberCount: () => 3,
      guessDMUserId: () => "",
      getMxcAvatarUrl: () => null,
      getAvatarFallbackMember: () => null,
      getMember: () => null,
      currentState: { getStateEvents: () => null },
    };
    render(
      <ClientContext.Provider value={{ mxcUrlToHttp: () => null, getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient}>
        <RoomSection group="rooms" items={[{ room, unread: 0, highlight: false } as never]} pref={{}} filtering={false} onChange={() => {}} selectedId={null} onSelect={() => {}} />
      </ClientContext.Provider>,
    );
    expect(screen.getByText("In a thread: see thread")).toBeTruthy();
  });
});
