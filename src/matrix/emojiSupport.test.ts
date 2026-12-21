import { describe, expect, it } from "vitest";
import { newestDrawableVersion } from "./emojiSupport";
import { toEmoji } from "./emoji";

describe("newestDrawableVersion", () => {
  it("stops at the first sample the system can't draw", () => {
    const missing = new Set(["🫪", "🫫"]);
    expect(newestDrawableVersion((e) => !missing.has(e))).toBe(16);
  });
  it("hides nothing when the probe throws (pixels that can't be read)", () => {
    expect(
      newestDrawableVersion(() => {
        throw new DOMException("The canvas has been tainted", "SecurityError");
      }),
    ).toBe(Infinity);
  });
  it("hides nothing when every sample draws, or when it can't be told", () => {
    expect(newestDrawableVersion(() => true)).toBe(Infinity);
    expect(newestDrawableVersion(null)).toBe(Infinity);
    expect(newestDrawableVersion(() => null)).toBe(Infinity);
  });
});

describe("toEmoji with a version limit", () => {
  it("leaves out emoji newer than the system draws, and reads the full data's fields", () => {
    const raw = [
      { hexcode: "1F44B", label: "waving hand", emoji: "👋", group: 1, order: 1, version: 0.6,
        skins: ["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"].map((m, i) => ({ hexcode: `1F44B-${m}`, emoji: `👋${i + 1}`, tone: i + 1 })) },
      { hexcode: "1FAEB", label: "cracking face", emoji: "🫫", group: 0, order: 2, version: 18 },
    ];
    const out = toEmoji(raw, {}, 17);
    expect(out.map((e) => e.label)).toEqual(["waving hand"]);
    expect(out[0].unicode).toBe("👋");
    expect(out[0].skins?.[4]).toBe("👋5");
  });

  it("drops skin tones newer than the system draws, keeping the emoji", () => {
    const raw = [
      { hexcode: "1F91D", label: "handshake", emoji: "🤝", group: 1, order: 1, version: 3,
        skins: ["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"].map((m, i) => ({ hexcode: `1F91D-${m}`, emoji: `🤝${i + 1}`, version: 14 })) },
    ];
    expect(toEmoji(raw, {}, 13)[0].skins).toBeUndefined();
    expect(toEmoji(raw, {}, 14)[0].skins).toHaveLength(5);
  });

  it("gives no tones unless all five are there (no gaps)", () => {
    const raw = [
      { hexcode: "1F44B", label: "waving hand", emoji: "👋", group: 1, order: 1, version: 0.6,
        skins: ["1F3FB", "1F3FC", "1F3FD", "1F3FF"].map((m, i) => ({ hexcode: `1F44B-${m}`, emoji: `👋${i}` })) },
    ];
    expect(toEmoji(raw, {})[0].skins).toBeUndefined();
  });
});
