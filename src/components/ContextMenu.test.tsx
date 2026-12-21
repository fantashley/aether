import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ContextMenu } from "./ContextMenu";

afterEach(cleanup);

function open() {
  const onClose = vi.fn();
  const fav = vi.fn();
  const leave = vi.fn();
  const back = document.createElement("button");
  document.body.append(back);
  render(
    <ContextMenu
      x={10}
      y={10}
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
});
