import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ContextMenu, TOUCH_GAP } from "./ContextMenu";

const insets = vi.hoisted(() => ({ top: 0, right: 0, bottom: 0, left: 0 }));
vi.mock("../safeArea", () => ({ safeInsets: () => insets }));

afterEach(() => {
  cleanup();
  Object.assign(insets, { top: 0, right: 0, bottom: 0, left: 0 });
});

function open(opts: { touch?: boolean; y?: number } = {}) {
  const onClose = vi.fn();
  const fav = vi.fn();
  const leave = vi.fn();
  const back = document.createElement("button");
  document.body.append(back);
  render(
    <ContextMenu
      x={10}
      y={opts.y ?? 10}
      touch={opts.touch}
      label="Lounge options"
      onClose={onClose}
      returnFocus={back}
      items={[
        { label: "Favorite", onSelect: fav },
        { label: "Copy link", onSelect: vi.fn() },
        { label: "Leave…", onSelect: leave, danger: true, separator: true },
      ]}
    />,
  );
  return { onClose, fav, leave, back, menu: screen.getByRole("menu", { name: "Lounge options" }) };
}

describe("context menu", () => {
  it("keeps inside the safe area, clear of the status bar and notch", () => {
    Object.assign(insets, { top: 47, left: 30 });
    const { menu } = open();
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(51);
    expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(34);
  });

  it("focuses the first item and moves with the arrow keys, wrapping", () => {
    const { menu } = open();
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
  });

  it("runs an item and closes", () => {
    const { onClose, fav } = open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Favorite" }));
    expect(fav).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on Escape, returning focus, or on a click outside", () => {
    const { onClose, back, menu } = open();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(back);
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Favorite" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  describe("opened by press and hold", () => {
    afterEach(() => vi.restoreAllMocks());

    it("highlights no item, though arrows still reach them", () => {
      const { menu } = open({ touch: true });
      expect(document.activeElement).toBe(menu);
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Favorite" }));
      (menu as HTMLElement).focus();
      fireEvent.keyDown(menu, { key: "ArrowUp" });
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Leave…" }));
    });

    it("chooses nothing as the finger that opened it lifts, however long it was held; a new tap or a key chooses", () => {
      const { leave, fav, onClose } = open({ touch: true });
      const item = screen.getByRole("menuitem", { name: "Leave…" });
      // The release click of the hold, with no press on the menu first.
      fireEvent.click(item, { detail: 1 });
      expect(leave).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      // Enter or Space on an item (a click with detail 0) chooses.
      fireEvent.click(screen.getByRole("menuitem", { name: "Favorite" }), { detail: 0 });
      expect(fav).toHaveBeenCalled();
    });

    it("a tap that starts on the menu chooses", () => {
      const { leave } = open({ touch: true });
      const item = screen.getByRole("menuitem", { name: "Leave…" });
      fireEvent.pointerDown(item, { pointerType: "touch" });
      fireEvent.click(item, { detail: 1 });
      expect(leave).toHaveBeenCalled();
    });

    it("too tall for either side, it takes the roomier one and scrolls, still clear of the finger", () => {
      Object.assign(insets, { top: 47, bottom: 34 });
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(window.innerHeight);
      const y = 270;
      const low = open({ touch: true, y }).menu;
      // Below: from y + gap to the bottom of the safe area.
      const below = window.innerHeight - 34 - 4 - (y + TOUCH_GAP);
      const above = y - TOUCH_GAP - (47 + 4);
      expect(below).toBeGreaterThan(above);
      expect(parseFloat(low.style.top)).toBe(y + TOUCH_GAP);
      expect(parseFloat(low.style.maxHeight)).toBe(below);
      cleanup();
      const y2 = window.innerHeight - 200;
      const high = open({ touch: true, y: y2 }).menu;
      expect(parseFloat(high.style.top)).toBe(47 + 4);
      expect(parseFloat(high.style.maxHeight)).toBe(y2 - TOUCH_GAP - (47 + 4));
      // Its bottom stays above the finger.
      expect(parseFloat(high.style.top) + parseFloat(high.style.maxHeight)).toBeLessThanOrEqual(y2 - TOUCH_GAP);
    });

    it("opens clear of the finger, below it or else above it", () => {
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
      const below = open({ touch: true, y: 50 }).menu;
      expect(parseFloat(below.style.top)).toBe(50 + TOUCH_GAP);
      cleanup();
      const above = open({ touch: true, y: window.innerHeight - 20 }).menu;
      expect(parseFloat(above.style.top)).toBe(window.innerHeight - 20 - TOUCH_GAP - 100);
    });

    it("from a mouse, the first item is chosen at once", () => {
      const { fav } = open();
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Favorite" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Favorite" }));
      expect(fav).toHaveBeenCalled();
    });
  });
});
