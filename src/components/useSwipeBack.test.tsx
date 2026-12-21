import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SWIPE_SETTLE_MS, useSwipeBack } from "./useSwipeBack";
import { LONG_PRESS_MS, useLongPress } from "./useLongPress";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup(enabled = true) {
  const onBack = vi.fn();
  function Pane({ on }: { on: boolean }) {
    const swipe = useSwipeBack(onBack, on);
    return (
      <main data-testid="pane" data-offset={swipe.offset ?? "rest"} {...swipe.handlers} style={swipe.style}>
        <p data-testid="text">Hello</p>
        <input aria-label="Message" />
        <pre data-testid="code" style={{ overflowX: "auto" }}>
          long line
        </pre>
      </main>
    );
  }
  const view = render(<Pane on={enabled} />);
  const code = screen.getByTestId("code");
  Object.defineProperty(code, "scrollWidth", { configurable: true, value: 800 });
  Object.defineProperty(code, "clientWidth", { configurable: true, value: 300 });
  return { onBack, pane: screen.getByTestId("pane"), rerender: (on: boolean) => view.rerender(<Pane on={on} />) };
}

const width = () => window.innerWidth; // jsdom lays nothing out, so the pane falls back to the window's width
const offset = () => screen.getByTestId("pane").dataset.offset;
const touch = (x: number, y = 100) => ({ pointerType: "touch", isPrimary: true, pointerId: 1, clientX: x, clientY: y });

function drag(on: Element, to: number[], { y = 100, end = "up" as "up" | "cancel" } = {}) {
  fireEvent.pointerDown(on, touch(to[0], y));
  for (const x of to.slice(1)) fireEvent.pointerMove(on, touch(x, y));
  if (end === "up") fireEvent.pointerUp(on, touch(to[to.length - 1], y));
  else fireEvent.pointerCancel(on, touch(to[to.length - 1], y));
}

describe("swipe back", () => {
  it("follows the finger, and past a third of the width slides away and goes back", () => {
    const { onBack } = setup();
    const text = screen.getByTestId("text");
    fireEvent.pointerDown(text, touch(20));
    fireEvent.pointerMove(text, touch(60));
    expect(offset()).toBe("40");
    expect(screen.getByTestId("pane").style.transform).toBe("translateX(40px)");
    fireEvent.pointerMove(text, touch(20 + width() * 0.5));
    fireEvent.pointerUp(text, touch(20 + width() * 0.5));
    expect(offset()).toBe(String(width()));
    expect(onBack).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(offset()).toBe("rest");
  });

  it("slides back when let go early, or when the browser takes the touch", () => {
    const { onBack } = setup();
    const text = screen.getByTestId("text");
    vi.setSystemTime(0);
    drag(text, [20, 40, 60, 80]);
    expect(offset()).toBe("0");
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(offset()).toBe("rest");
    drag(text, [20, 40, 20 + width() * 0.6], { end: "cancel" });
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("leaves vertical scrolling, left swipes and a mouse alone", () => {
    const { onBack } = setup();
    const text = screen.getByTestId("text");
    fireEvent.pointerDown(text, touch(20, 100));
    fireEvent.pointerMove(text, touch(24, 140)); // mostly down: a scroll
    fireEvent.pointerMove(text, touch(500, 140));
    fireEvent.pointerUp(text, touch(500, 140));
    expect(offset()).toBe("rest");
    drag(text, [300, 280, 600]); // started left
    expect(offset()).toBe("rest");
    fireEvent.pointerDown(text, { ...touch(20), pointerType: "mouse" });
    fireEvent.pointerMove(text, { ...touch(600), pointerType: "mouse" });
    expect(offset()).toBe("rest");
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).not.toHaveBeenCalled();
  });

  it("leaves a field, and something that scrolls sideways, to themselves", () => {
    setup();
    drag(screen.getByRole("textbox"), [20, 60, 600]);
    expect(offset()).toBe("rest");
    drag(screen.getByTestId("code"), [20, 60, 600]);
    expect(offset()).toBe("rest");
  });

  it("does nothing while turned off, and turning it off mid-swipe puts the pane back", () => {
    const off = setup(false);
    drag(screen.getByTestId("text"), [20, 60, 600]);
    expect(offset()).toBe("rest");
    cleanup();
    const { rerender, onBack } = setup(true);
    const text = screen.getByTestId("text");
    fireEvent.pointerDown(text, touch(20));
    fireEvent.pointerMove(text, touch(80));
    expect(offset()).toBe("60");
    rerender(false);
    expect(offset()).toBe("rest");
    fireEvent.pointerUp(text, touch(600));
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).not.toHaveBeenCalled();
    expect(off.onBack).not.toHaveBeenCalled();
  });

  it("never goes back once turned off, even mid-settle, nor after being turned on again", () => {
    const { rerender, onBack } = setup(true);
    const text = screen.getByTestId("text");
    drag(text, [20, 60, 20 + width() * 0.6]);
    expect(offset()).toBe(String(width()));
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS / 2));
    rerender(false);
    rerender(true);
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS * 2));
    expect(onBack).not.toHaveBeenCalled();
    expect(offset()).toBe("rest");
  });

  it("a quick flick goes back, but not once the finger has rested", () => {
    const { onBack } = setup();
    const text = screen.getByTestId("text");
    const flick = (restMs: number) => {
      fireEvent.pointerDown(text, touch(20));
      act(() => vi.advanceTimersByTime(10));
      fireEvent.pointerMove(text, touch(40));
      act(() => vi.advanceTimersByTime(10));
      fireEvent.pointerMove(text, touch(70));
      act(() => vi.advanceTimersByTime(restMs));
      fireEvent.pointerUp(text, touch(70));
      act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    };
    flick(1000);
    expect(onBack).not.toHaveBeenCalled();
    flick(5);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("swipe back with press and hold inside", () => {
  it("lets go of a touch once a press and hold has taken it", () => {
    const onBack = vi.fn();
    const onHold = vi.fn();
    function Stage() {
      const swipe = useSwipeBack(onBack, true);
      const hold = useLongPress(onHold);
      return (
        <main data-testid="pane" data-offset={swipe.offset ?? "rest"} {...swipe.handlers} style={swipe.style}>
          <div data-testid="msg" {...hold}>
            Hello
          </div>
        </main>
      );
    }
    render(<Stage />);
    const msg = screen.getByTestId("msg");
    fireEvent.pointerDown(msg, touch(20));
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 10));
    expect(onHold).toHaveBeenCalled();
    fireEvent.pointerMove(msg, touch(40));
    fireEvent.pointerMove(msg, touch(20 + width() * 0.7));
    expect(offset()).toBe("rest");
    fireEvent.pointerUp(msg, touch(20 + width() * 0.7));
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).not.toHaveBeenCalled();
    // The next touch swipes as usual.
    fireEvent.pointerDown(msg, touch(20));
    fireEvent.pointerMove(msg, touch(60));
    fireEvent.pointerMove(msg, touch(20 + width() * 0.7));
    fireEvent.pointerUp(msg, touch(20 + width() * 0.7));
    act(() => vi.advanceTimersByTime(SWIPE_SETTLE_MS));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
