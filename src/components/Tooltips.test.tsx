import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { placeTooltip, Tooltips } from "./Tooltips";
import { LONG_PRESS_MS } from "./useLongPress";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup() {
  render(
    <>
      <Tooltips />
      <button data-tip="Reply" aria-label="Reply">
        <svg />
      </button>
      <button>Plain</button>
    </>,
  );
  return screen.getByRole("button", { name: "Reply" });
}

const touch = { pointerType: "touch", isPrimary: true, pointerId: 1, clientX: 20, clientY: 20 };
function setupHold() {
  const onClick = vi.fn();
  render(
    <>
      <Tooltips />
      <button data-tip="Ann reacted with 👍" data-tip-hold="" onClick={onClick}>
        <span>👍</span>
      </button>
      <button data-tip="Reply" onClick={onClick}>Reply</button>
    </>,
  );
  return { onClick, chip: screen.getByText("👍") };
}
const tipShown = (text: string) => screen.queryByText(text, { selector: ".tooltip" });

describe("press and hold, on a touch screen", () => {
  it("shows the tooltip, keeps it after the lift (which isn't a tap), and hides it on the next touch", () => {
    const { onClick, chip } = setupHold();
    fireEvent.pointerDown(chip, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 50));
    expect(tipShown("Ann reacted with 👍")).toBeNull();
    act(() => vi.advanceTimersByTime(60));
    expect(tipShown("Ann reacted with 👍")).toBeTruthy();
    fireEvent.pointerUp(chip, touch);
    // The finger leaving the screen, and compatibility focus events.
    fireEvent.pointerOut(chip, { ...touch, relatedTarget: null });
    fireEvent.focusIn(chip);
    fireEvent.focusOut(chip);
    fireEvent.click(chip, { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();
    expect(tipShown("Ann reacted with 👍")).toBeTruthy();
    fireEvent.pointerDown(document.body, touch);
    expect(tipShown("Ann reacted with 👍")).toBeNull();
    // The next tap is a tap again.
    fireEvent.pointerDown(chip, touch);
    fireEvent.pointerUp(chip, touch);
    fireEvent.click(chip, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("doesn't take an iPhone's haptic tick, a click of its own, for the lift (#239)", () => {
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)");
    const { onClick, chip } = setupHold();
    const ticks = vi.fn();
    document.addEventListener("click", ticks);
    fireEvent.pointerDown(chip, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    expect(ticks).toHaveBeenCalled();
    document.removeEventListener("click", ticks);
    agent.mockRestore();
    fireEvent.pointerUp(chip, touch);
    fireEvent.click(chip, { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();
    expect(tipShown("Ann reacted with 👍")).toBeTruthy();
  });

  it("lets a keyboard press through after a hold the browser followed with no click", () => {
    const { onClick, chip } = setupHold();
    fireEvent.pointerDown(chip, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    fireEvent.pointerUp(chip, touch);
    // No click; then Enter on the focused chip.
    fireEvent.keyDown(chip, { key: "Enter" });
    fireEvent.click(chip, { detail: 0 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("does nothing on a quick tap, or a finger that moves away", () => {
    const { onClick, chip } = setupHold();
    fireEvent.pointerDown(chip, touch);
    fireEvent.pointerUp(chip, touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    expect(tipShown("Ann reacted with 👍")).toBeNull();
    fireEvent.click(chip, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(chip, touch);
    fireEvent.pointerMove(chip, { ...touch, clientY: 40 });
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    expect(tipShown("Ann reacted with 👍")).toBeNull();
  });

  it("only for elements with data-tip-hold", () => {
    setupHold();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Reply" }), touch);
    act(() => vi.advanceTimersByTime(LONG_PRESS_MS + 50));
    expect(tipShown("Reply")).toBeNull();
  });
});

describe("tooltips", () => {
  it("shows a button's name 150 ms after the pointer rests on it, and hides on leaving", () => {
    const btn = setup();
    fireEvent.pointerOver(btn.querySelector("svg")!, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(100));
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
    act(() => vi.advanceTimersByTime(60));
    expect(screen.getByText("Reply", { selector: ".tooltip" })).toBeTruthy();
    fireEvent.pointerOver(screen.getByRole("button", { name: "Plain" }), { pointerType: "mouse" });
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
  });

  it("doesn't show for touch, and hides on a press", () => {
    const btn = setup();
    fireEvent.pointerOver(btn, { pointerType: "touch" });
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    fireEvent.pointerDown(btn);
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
  });

  it("hides when the pointer leaves for nothing (out of the window), even before it showed", () => {
    const btn = setup();
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByText("Reply", { selector: ".tooltip" })).toBeTruthy();
    fireEvent.pointerOut(btn, { pointerType: "mouse", relatedTarget: null });
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    fireEvent.pointerOut(btn, { pointerType: "mouse", relatedTarget: null });
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
  });

  it("stays while the pointer moves within the button", () => {
    const btn = setup();
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    fireEvent.pointerOut(btn, { pointerType: "mouse", relatedTarget: btn.querySelector("svg") });
    expect(screen.getByText("Reply", { selector: ".tooltip" })).toBeTruthy();
  });

  it("hides when the focused button is used from the keyboard", () => {
    const btn = setup();
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByText("Reply", { selector: ".tooltip" })).toBeTruthy();
    fireEvent.keyDown(btn, { key: "Enter" });
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
    fireEvent.pointerOver(document.body, { pointerType: "mouse" });
    fireEvent.pointerOver(btn, { pointerType: "mouse" });
    act(() => vi.advanceTimersByTime(200));
    fireEvent.click(btn);
    expect(screen.queryByText("Reply", { selector: ".tooltip" })).toBeNull();
  });
});

describe("placeTooltip", () => {
  const at = (top: number, bottom = top + 20, center = 300) => ({ top, bottom, center });
  it("goes above the element when it fits there", () => {
    expect(placeTooltip(at(200), 100, 24, 800, 600)).toMatchObject({ top: 200 - 6 - 24, left: 250 });
  });
  it("goes below a multi-line tooltip that wouldn't fit above (near the top)", () => {
    // 60 px down, an 83 px tall list: below it, whole.
    const p = placeTooltip(at(60, 80), 280, 83, 800, 600);
    expect(p.top).toBe(86);
    expect(p.top + 83).toBeLessThanOrEqual(600 - 4);
  });
  it("moves, rather than cuts, a tooltip that fits on neither side but fits the window", () => {
    // 300 px window, element at 120–140, a 180 px list: below has more room.
    const p = placeTooltip(at(120, 140), 280, 180, 800, 300);
    expect(p.top).toBeGreaterThanOrEqual(4);
    expect(p.top + 180).toBeLessThanOrEqual(300 - 4);
    expect(p.maxHeight).toBeGreaterThanOrEqual(180);
    // And where above has more room.
    const q = placeTooltip(at(160, 180), 280, 180, 800, 300);
    expect(q.top).toBeGreaterThanOrEqual(4);
    expect(q.top + 180).toBeLessThanOrEqual(300 - 4);
    expect(q.maxHeight).toBeGreaterThanOrEqual(180);
  });
  it("cuts only a tooltip taller than the window", () => {
    const p = placeTooltip(at(120, 140), 280, 400, 800, 300);
    expect(p.top).toBe(4);
    expect(p.maxHeight).toBe(292);
  });
  it("stays inside the window when it fits on neither side, and sideways too", () => {
    const p = placeTooltip(at(100, 500, 5), 280, 300, 800, 600);
    expect(p.top).toBeGreaterThanOrEqual(4);
    expect(p.top + p.maxHeight).toBeLessThanOrEqual(600 - 4);
    expect(p.left).toBe(4);
    expect(placeTooltip(at(200, 220, 795), 100, 24, 800, 600).left).toBe(800 - 4 - 100);
  });
});
