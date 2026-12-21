import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { LONG_PRESS_MS, useLongPress } from "./useLongPress";
import { ContextMenu } from "./ContextMenu";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  const onLongPress = vi.fn();
  const onClick = vi.fn();
  function Probe() {
    const handlers = useLongPress(onLongPress);
    return (
      <div {...handlers} data-testid="msg">
        <button onClick={onClick}>Link</button>
      </div>
    );
  }
  render(<Probe />);
  return { onLongPress, onClick, msg: screen.getByTestId("msg"), link: screen.getByRole("button") };
}

const touch = { pointerType: "touch", isPrimary: true, clientX: 50, clientY: 60 };

describe("press and hold", () => {
  it("leaves a hold on an element with its own hold (data-tip-hold) to that element", () => {
    const onLongPress = vi.fn();
    function Probe() {
      const handlers = useLongPress(onLongPress);
      return (
        <div {...handlers}>
          <button data-tip="Ann reacted with 👍" data-tip-hold="">
            <span>👍</span>
          </button>
        </div>
      );
    }
    render(<Probe />);
    fireEvent.pointerDown(screen.getByText("👍"), touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it("fires where a finger rested long enough, and the lifting tap isn't a click", () => {
    const { onLongPress, onClick, msg, link } = setup();
    fireEvent.pointerDown(link, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 50));
    expect(onLongPress).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(60));
    expect(onLongPress).toHaveBeenCalledWith({ x: 50, y: 60 });
    fireEvent.pointerUp(msg, touch);
    fireEvent.click(link, { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();
    // The next tap is a click again.
    fireEvent.pointerDown(link, touch);
    fireEvent.pointerUp(link, touch);
    fireEvent.click(link, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("never swallows a click from the keyboard, even when no tap followed the hold", () => {
    const { onLongPress, onClick, msg, link } = setup();
    fireEvent.pointerDown(link, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 10));
    expect(onLongPress).toHaveBeenCalled();
    fireEvent.pointerUp(msg, touch);
    // No click after the hold (the browser held it back); then Enter.
    fireEvent.click(link, { detail: 0 });
    expect(onClick).toHaveBeenCalledTimes(1);
    // And the next tap isn't swallowed either.
    fireEvent.pointerDown(link, touch);
    fireEvent.pointerUp(link, touch);
    fireEvent.click(link, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("doesn't fire when lifted early, moved away (scrolling) or cancelled", () => {
    const { onLongPress, msg } = setup();
    fireEvent.pointerDown(msg, touch);
    act(() => vi.advanceTimersByTime(200));
    fireEvent.pointerUp(msg, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    fireEvent.pointerDown(msg, touch);
    fireEvent.pointerMove(msg, { ...touch, clientY: 80 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    fireEvent.pointerDown(msg, touch);
    fireEvent.pointerCancel(msg, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
    // A small wobble is still a hold.
    fireEvent.pointerDown(msg, touch);
    fireEvent.pointerMove(msg, { ...touch, clientX: 53 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it("is for touch only: a mouse has hover and right-click", () => {
    const { onLongPress, msg } = setup();
    fireEvent.pointerDown(msg, { ...touch, pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it("the browser's own long-press menu event, arriving after ours opened, neither closes ours nor shows", () => {
    function Msg() {
      const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
      const handlers = useLongPress(setMenu);
      return (
        <div {...handlers} data-testid="msg">
          <a href="#x">link</a>
          {menu && <ContextMenu x={menu.x} y={menu.y} label="Message actions" items={[{ label: "Reply", onSelect: () => {} }]} onClose={() => setMenu(null)} />}
        </div>
      );
    }
    render(<Msg />);
    const link = screen.getByText("link");
    fireEvent.pointerDown(link, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 10));
    expect(screen.getByRole("menu", { name: "Message actions" })).toBeTruthy();
    const native = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(native);
    });
    expect(native.defaultPrevented).toBe(true);
    expect(screen.getByRole("menu", { name: "Message actions" })).toBeTruthy();
    // Once the touch is over, a right-click elsewhere closes it as usual.
    fireEvent.pointerUp(link, touch);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.contextMenu(document.body);
    expect(screen.queryByRole("menu", { name: "Message actions" })).toBeNull();
  });

  it("doesn't start on an overlay rendered elsewhere (a picker) though its events pass through", () => {
    const onLongPress = vi.fn();
    function Msg() {
      const handlers = useLongPress(onLongPress);
      return <div {...handlers}>{createPortal(<input aria-label="Search emoji" />, document.body)}</div>;
    }
    render(<Msg />);
    fireEvent.pointerDown(screen.getByRole("textbox", { name: "Search emoji" }), touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it("doesn't start in a dialog inside the element (the image viewer), whose clicks stay its own", () => {
    const onLongPress = vi.fn();
    const onClick = vi.fn();
    function Msg() {
      const handlers = useLongPress(onLongPress);
      return (
        <div {...handlers}>
          <div role="dialog" aria-modal="true" aria-label="Photo">
            <img alt="Photo" onClick={onClick} />
          </div>
        </div>
      );
    }
    render(<Msg />);
    const img = screen.getByRole("img", { name: "Photo" });
    fireEvent.pointerDown(img, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
    fireEvent.pointerUp(img, touch);
    fireEvent.click(img);
    expect(onClick).toHaveBeenCalled();
  });
});
