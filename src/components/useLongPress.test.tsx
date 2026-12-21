import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LONG_PRESS_MS, useLongPress } from "./useLongPress";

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
  it("fires where a finger rested long enough, and the lifting tap isn't a click", () => {
    const { onLongPress, onClick, msg, link } = setup();
    fireEvent.pointerDown(link, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 50));
    expect(onLongPress).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(60));
    expect(onLongPress).toHaveBeenCalledWith({ x: 50, y: 60 });
    fireEvent.pointerUp(msg, touch);
    fireEvent.click(link);
    expect(onClick).not.toHaveBeenCalled();
    // The next tap is a click again.
    fireEvent.pointerDown(link, touch);
    fireEvent.pointerUp(link, touch);
    fireEvent.click(link);
    expect(onClick).toHaveBeenCalledTimes(1);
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
});
