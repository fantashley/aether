import { expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (..._: unknown[]): Promise<unknown> => null));
vi.hoisted(() => Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)" }));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => true, invoke }));

import { hapticTap } from "./haptics";

it("in the phone app, asks the system, not the browser", async () => {
  const click = vi.spyOn(HTMLElement.prototype, "click");
  hapticTap();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("plugin:aether|haptic");
  expect(click).not.toHaveBeenCalled();
});

it("isn't stopped by a phone that refuses", async () => {
  invoke.mockRejectedValueOnce(new Error("no"));
  expect(() => hapticTap()).not.toThrow();
  await new Promise((done) => setTimeout(done));
});
