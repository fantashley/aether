import { afterEach, describe, expect, it, vi } from "vitest";
import { hapticTap } from "./haptics";

const original = { vibrate: navigator.vibrate, ua: navigator.userAgent };
afterEach(() => {
  Object.defineProperty(navigator, "vibrate", { configurable: true, value: original.vibrate });
  Object.defineProperty(navigator, "userAgent", { configurable: true, value: original.ua });
  vi.restoreAllMocks();
});

describe("haptic tap", () => {
  it("vibrates briefly where the browser can", () => {
    const vibrate = vi.fn(() => true);
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
    hapticTap();
    expect(vibrate).toHaveBeenCalledWith(10);
  });

  it("on an iPhone, toggles a hidden switch through its label, leaving nothing behind", () => {
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)" });
    const clicks: HTMLLabelElement[] = [];
    vi.spyOn(HTMLElement.prototype, "click").mockImplementation(function (this: HTMLElement) {
      clicks.push(this as HTMLLabelElement);
    });
    hapticTap();
    expect(clicks).toHaveLength(1);
    const input = clicks[0].querySelector("input")!;
    expect(input.type).toBe("checkbox");
    expect(input.hasAttribute("switch")).toBe(true);
    expect(document.body.contains(clicks[0])).toBe(false);
  });

  it("does nothing elsewhere", () => {
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
    const click = vi.spyOn(HTMLElement.prototype, "click");
    hapticTap();
    expect(click).not.toHaveBeenCalled();
    expect(document.body.children.length).toBe(0);
  });

  it("never throws, and leaves nothing behind, when the device refuses", () => {
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: () => { throw new Error("blocked"); } });
    expect(() => hapticTap()).not.toThrow();
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: undefined });
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)" });
    vi.spyOn(HTMLElement.prototype, "click").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => hapticTap()).not.toThrow();
    expect(document.body.children.length).toBe(0);
  });
});

