import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Tooltips } from "./Tooltips";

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
