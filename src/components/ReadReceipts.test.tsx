import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { MAX_FACES, ReadReceipts, seenAt } from "./ReadReceipts";

afterEach(cleanup);

const client = { getUserId: () => "@me:hs", mxcUrlToHttp: () => null } as unknown as MatrixClient;
const names: Record<string, string> = { "@a:hs": "Ada", "@b:hs": "Bo", "@c:hs": "Cy", "@d:hs": "Di", "@e:hs": "Ed", "@f:hs": "Flo" };
const room = {
  getMember: (id: string) => (names[id] ? { name: names[id], getMxcAvatarUrl: () => undefined } : null),
  getJoinedMemberCount: () => 7,
  getInvitedMemberCount: () => 0,
} as unknown as Room;

function show(readers: { userId: string; ts: number | null }[]) {
  render(
    <ClientContext.Provider value={client}>
      <button>before</button>
      <ReadReceipts room={room} readers={readers} />
    </ClientContext.Provider>,
  );
}

const now = new Date(2026, 11, 21, 18, 0).getTime();
const at = (h: number, m: number, daysAgo = 0) => new Date(2026, 11, 21 - daysAgo, h, m).getTime();

describe("seen at", () => {
  it("says the time today, 'yesterday', or the day before that", () => {
    expect(seenAt(at(9, 41), now)).toMatch(/^Seen 9:41/);
    expect(seenAt(at(9, 41, 1), now)).toMatch(/^Seen yesterday at 9:41/);
    expect(seenAt(at(9, 41, 3), now)).toMatch(/^Seen .*December 18.* at 9:41/);
    expect(seenAt(null, now)).toBe("Seen");
  });
});

describe("read receipts", () => {
  it("shows a few faces, then how many more, and says who", () => {
    const readers = Object.keys(names).map((userId) => ({ userId, ts: null }));
    show(readers);
    const faces = screen.getByRole("button", { name: "Seen by Ada, Bo and 4 others" });
    expect(faces.querySelectorAll(".avatar")).toHaveLength(MAX_FACES);
    expect(faces.textContent).toContain(`+${readers.length - MAX_FACES}`);
  });

  it("names one, two or three people in full", () => {
    show([{ userId: "@a:hs", ts: null }, { userId: "@b:hs", ts: null }, { userId: "@zed:hs", ts: null }]);
    expect(screen.getByRole("button", { name: "Seen by Ada, Bo and @zed:hs" })).toBeTruthy();
  });

  it("lists each person and when they saw it, and closes on Escape or a click elsewhere", () => {
    show([{ userId: "@a:hs", ts: Date.now() }, { userId: "@b:hs", ts: null }]);
    const faces = screen.getByRole("button", { name: /Seen by/ });
    fireEvent.click(faces);
    expect(faces.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("dialog", { name: "Seen by" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((li) => li.querySelector("strong")!.textContent)).toEqual(["Ada", "Bo"]);
    expect(items[0].textContent).toMatch(/Seen \d/);
    expect(items[1].textContent).toMatch(/Seen$/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(faces);
    fireEvent.click(faces);
    fireEvent.pointerDown(screen.getByRole("button", { name: "before" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the list inside the screen, and closes when the page scrolls", () => {
    show([{ userId: "@a:hs", ts: null }]);
    const faces = screen.getByRole("button", { name: /Seen by/ });
    // Faces at the very left edge, near the top: the list can't sit left of them, nor above.
    faces.getBoundingClientRect = () => ({ left: 2, right: 20, top: 10, bottom: 26, width: 18, height: 16, x: 2, y: 10, toJSON: () => ({}) });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 220 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 100 });
    try {
      fireEvent.click(faces);
      const list = screen.getByRole("dialog");
      expect(parseFloat(list.style.left)).toBeGreaterThanOrEqual(8);
      expect(parseFloat(list.style.top)).toBe(30);
      fireEvent.scroll(document.body);
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(faces);
      fireEvent(window, new Event("resize"));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
    }
  });

  it("stays open on a click inside it", () => {
    show([{ userId: "@a:hs", ts: null }]);
    fireEvent.click(screen.getByRole("button", { name: /Seen by/ }));
    fireEvent.pointerDown(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("shows nothing for no one", () => {
    show([]);
    expect(screen.queryByRole("button", { name: /Seen by/ })).toBeNull();
  });
});
