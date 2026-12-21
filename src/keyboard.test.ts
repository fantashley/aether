import { describe, expect, it, vi } from "vitest";
import { fitToKeyboard, KEYBOARD_MIN } from "./keyboard";

function fakeWindow(height = 800) {
  const vv = Object.assign(new EventTarget(), { width: 390, height, scale: 1, offsetTop: 0 });
  const win = { innerHeight: height, scrollY: 0, scrollTo: vi.fn(), visualViewport: vv };
  const root = document.createElement("html");
  return { vv, win, root };
}

describe("fitting the app above the keyboard", () => {
  it("sizes the app to the visible part and undoes iOS's scroll while the keyboard is open", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    expect(root.classList.contains("keyboard-open")).toBe(false);
    vv.height = 460;
    win.scrollY = 300;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(true);
    expect(root.style.getPropertyValue("--app-height")).toBe("460px");
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    // Closed again.
    vv.height = 800;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
    expect(root.style.getPropertyValue("--app-height")).toBe("");
  });

  it("sees the keyboard when the window's height shrinks with it too (an iOS home-screen app)", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    vv.height = 460;
    win.innerHeight = 460;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(true);
    expect(root.style.getPropertyValue("--app-height")).toBe("460px");
    vv.height = 800;
    win.innerHeight = 800;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
  });

  it("measures the full height afresh when the phone turns", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    // Landscape: wider and shorter, no keyboard.
    vv.width = 844;
    vv.height = 390;
    win.innerHeight = 390;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
    // Its keyboard.
    vv.height = 200;
    win.innerHeight = 200;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(true);
  });

  it("ignores a small change (a toolbar) and zooming in", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    vv.height = 800 - KEYBOARD_MIN + 10;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
    vv.height = 400;
    vv.scale = 2;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
    expect(win.scrollTo).not.toHaveBeenCalled();
  });

  it("follows the visible part when iOS pans it down with the page unscrolled", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    vv.height = 460;
    vv.offsetTop = 140;
    vv.dispatchEvent(new Event("resize"));
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    // The page reaches the visible part's bottom; the app starts at its top.
    expect(root.style.getPropertyValue("--app-offset")).toBe("140px");
    expect(root.style.getPropertyValue("--app-height")).toBe("600px");
    // Panned back (or further) by a later scroll.
    win.scrollTo.mockClear();
    vv.offsetTop = 60;
    vv.dispatchEvent(new Event("scroll"));
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(root.style.getPropertyValue("--app-offset")).toBe("60px");
    expect(root.style.getPropertyValue("--app-height")).toBe("520px");
    vv.offsetTop = 0;
    vv.height = 800;
    vv.dispatchEvent(new Event("resize"));
    expect(root.style.getPropertyValue("--app-offset")).toBe("");
  });

  it("undoes a later scroll while it stays open", () => {
    const { vv, win, root } = fakeWindow();
    fitToKeyboard(win, root);
    vv.height = 460;
    vv.dispatchEvent(new Event("resize"));
    win.scrollTo.mockClear();
    win.scrollY = 120;
    vv.dispatchEvent(new Event("scroll"));
    expect(win.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("does nothing without a visual viewport, and stops cleanly", () => {
    const { vv, win, root } = fakeWindow();
    expect(() => fitToKeyboard({ ...win, visualViewport: null }, root)()).not.toThrow();
    const stop = fitToKeyboard(win, root);
    vv.height = 460;
    vv.dispatchEvent(new Event("resize"));
    stop();
    expect(root.classList.contains("keyboard-open")).toBe(false);
    vv.height = 300;
    vv.dispatchEvent(new Event("resize"));
    expect(root.classList.contains("keyboard-open")).toBe(false);
  });
});
