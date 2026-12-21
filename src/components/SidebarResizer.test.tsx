import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SidebarResizer, useSidebarWidth } from "./SidebarResizer";

function Harness() {
  const [width, setWidth, max] = useSidebarWidth();
  return (
    <>
      <output>{width}</output>
      <SidebarResizer width={width} max={max} onResize={setWidth} />
    </>
  );
}

const shown = () => Number(screen.getByRole("status").textContent);
const saved = () => localStorage.getItem("aether.sidebarWidth");

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
});
afterEach(cleanup);

describe("resizing the sidebar", () => {
  it("follows a drag, saving only when it ends", () => {
    render(<Harness />);
    const grip = screen.getByRole("separator");
    expect(shown()).toBe(300);
    fireEvent.pointerDown(grip, { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientX: 380, pointerId: 1 });
    expect(shown()).toBe(380);
    expect(saved()).toBeNull();
    expect(document.body.classList.contains("resizing")).toBe(true);
    fireEvent.pointerUp(grip, { clientX: 400, pointerId: 1 });
    expect(shown()).toBe(400);
    expect(saved()).toBe("400");
    expect(document.body.classList.contains("resizing")).toBe(false);
  });

  it("stays between 220px and the smaller of 560px and 60% of the window", () => {
    render(<Harness />);
    const grip = screen.getByRole("separator");
    fireEvent.pointerDown(grip, { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerUp(grip, { clientX: 2000, pointerId: 1 });
    expect(shown()).toBe(560);
    fireEvent.pointerDown(grip, { button: 0, clientX: 560, pointerId: 1 });
    fireEvent.pointerUp(grip, { clientX: 0, pointerId: 1 });
    expect(shown()).toBe(220);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 500 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    fireEvent.keyDown(grip, { key: "End" });
    expect(shown()).toBe(300); // 60% of 500
  });

  it("narrows itself when the window shrinks", () => {
    localStorage.setItem("aether.sidebarWidth", "500");
    render(<Harness />);
    expect(shown()).toBe(500);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(shown()).toBe(360);
  });

  it("advertises the new widest width when the window resizes, even if its own width stays", () => {
    render(<Harness />);
    const grip = screen.getByRole("separator");
    expect(grip.getAttribute("aria-valuemax")).toBe("560");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(shown()).toBe(300);
    expect(grip.getAttribute("aria-valuemax")).toBe("480");
  });

  it("works from the keyboard, and resets on double-click", () => {
    localStorage.setItem("aether.sidebarWidth", "nonsense");
    render(<Harness />);
    const grip = screen.getByRole("separator");
    expect(shown()).toBe(300);
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    expect(shown()).toBe(316);
    fireEvent.keyDown(grip, { key: "ArrowLeft" });
    fireEvent.keyDown(grip, { key: "ArrowLeft" });
    expect(shown()).toBe(284);
    fireEvent.keyDown(grip, { key: "Home" });
    expect(shown()).toBe(220);
    expect(grip.getAttribute("aria-valuenow")).toBe("220");
    fireEvent.doubleClick(grip);
    expect(shown()).toBe(300);
    expect(saved()).toBe("300");
  });

  it("ignores other mouse buttons", () => {
    render(<Harness />);
    const grip = screen.getByRole("separator");
    fireEvent.pointerDown(grip, { button: 2, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(grip, { clientX: 400, pointerId: 1 });
    expect(shown()).toBe(300);
  });
});
