import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REST_MS, followTouch } from "./touchScroll";

/** A finger (or some, at once) touching or leaving what it's dispatched on. */
const touch = (type: string, ...ids: number[]) => {
  const e = new Event(type, { bubbles: true });
  return Object.defineProperty(e, "changedTouches", { get: () => ids.map((identifier) => ({ identifier, target: e.target })) });
};
let el: HTMLElement;
let row: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  el = document.createElement("div");
  row = el.appendChild(document.createElement("p"));
});
afterEach(() => void vi.useRealTimers());

/** Whether it has come to rest, asked now and again after `ms`. */
async function rests(t: ReturnType<typeof followTouch>) {
  let done = false;
  void t.atRest().then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return { now: () => done, after: async (ms: number) => (await vi.advanceTimersByTimeAsync(ms), done) };
}

describe("a scroll by touch", () => {
  it("is at rest when there's none, or only the wheel turns", async () => {
    const t = followTouch(el);
    el.dispatchEvent(new Event("wheel"));
    el.dispatchEvent(new Event("scroll"));
    expect((await rests(t)).now()).toBe(true);
  });

  it("isn't while a finger is on it, nor while it coasts afterwards", async () => {
    const t = followTouch(el);
    row.dispatchEvent(touch("touchstart", 1));
    const r = await rests(t);
    expect(await r.after(REST_MS * 5)).toBe(false);
    row.dispatchEvent(touch("touchend", 1));
    for (let i = 0; i < 10; i++) {
      el.dispatchEvent(new Event("scroll"));
      expect(await r.after(REST_MS / 2)).toBe(false);
    }
    expect(await r.after(REST_MS)).toBe(true);
  });

  it("sees the finger lift though the row under it has gone", async () => {
    const t = followTouch(el);
    row.dispatchEvent(touch("touchstart", 1));
    row.remove();
    row.dispatchEvent(touch("touchend", 1));
    expect(await (await rests(t)).after(REST_MS * 2)).toBe(true);
  });

  it("waits for each finger that began on it, and no others", async () => {
    const t = followTouch(el);
    row.dispatchEvent(touch("touchstart", 1));
    row.dispatchEvent(touch("touchstart", 2));
    row.dispatchEvent(touch("touchend", 1));
    const r = await rests(t);
    expect(await r.after(REST_MS * 2)).toBe(false);
    row.dispatchEvent(touch("touchend", 2));
    expect(await r.after(REST_MS * 2)).toBe(true);
  });

  it("isn't any other scroll once that has come to rest", async () => {
    const t = followTouch(el);
    row.dispatchEvent(touch("touchstart", 1));
    row.dispatchEvent(touch("touchend", 1));
    await vi.advanceTimersByTimeAsync(REST_MS);
    el.dispatchEvent(new Event("scroll"));
    expect((await rests(t)).now()).toBe(true);
  });

  it("holds nothing up once it's no longer followed", async () => {
    const t = followTouch(el);
    row.dispatchEvent(touch("touchstart", 1));
    const r = await rests(t);
    t.stop();
    expect(await r.after(50)).toBe(true);
  });
});
