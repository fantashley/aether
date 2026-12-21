import { beforeEach, describe, expect, it } from "vitest";
import { recentEmoji, rememberEmoji, savedTone, searchEmoji, toEmoji, withSkin } from "./emoji";

const raw = [
  { hexcode: "1F3FB", label: "light skin tone", unicode: "🏻", group: 2, order: 5000 }, // a component
  { hexcode: "1F1E6", label: "regional indicator A", unicode: "🇦" }, // no group
  {
    hexcode: "1F44B",
    label: "waving hand",
    unicode: "👋",
    group: 1,
    order: 189,
    tags: ["hello", "wave"],
    skins: ["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"].map((t, i) => ({ hexcode: `1F44B-${t}`, unicode: `👋${["🏻", "🏼", "🏽", "🏾", "🏿"][i]}` })),
  },
  { hexcode: "1F44D", label: "thumbs up", unicode: "👍", group: 1, order: 200, tags: ["yes", "good"] },
  { hexcode: "1F600", label: "grinning face", unicode: "😀", group: 0, order: 1, tags: ["face", "grin"] },
  { hexcode: "1F606", label: "grinning squinting face", unicode: "😆", group: 0, order: 6, tags: ["laugh", "happy"] },
  {
    hexcode: "1F91D",
    label: "handshake",
    unicode: "🤝",
    group: 1,
    order: 300,
    // Two-person emoji: mixed pairs as well as one tone each.
    skins: [
      ...["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"].map((t) => ({ hexcode: `1F91D-${t}`, unicode: `🤝${t}` })),
      { hexcode: "1FAF1-1F3FB-200D-1FAF2-1F3FC", unicode: "🫱🏻‍🫲🏼" },
    ],
  },
  {
    hexcode: "1F9D1-200D-1F91D-200D-1F9D1",
    label: "people holding hands",
    unicode: "🧑‍🤝‍🧑",
    group: 1,
    order: 400,
    // Same-tone pairs repeat the modifier; mixed pairs come first here, darkest first.
    skins: [
      { hexcode: "1F9D1-1F3FF-200D-1F91D-200D-1F9D1-1F3FB", unicode: "mixed" },
      ...["1F3FF", "1F3FE", "1F3FD", "1F3FC", "1F3FB"].map((t) => ({ hexcode: `1F9D1-${t}-200D-1F91D-200D-1F9D1-${t}`, unicode: `pair-${t}` })),
    ],
  },
];
const codes = { "1F44D": ["+1", "thumbsup"], "1F600": "grinning" };

describe("emoji data", () => {
  const all = toEmoji(raw, codes);

  it("keeps pickable emoji in Unicode's order, without components", () => {
    expect(all.map((e) => e.unicode)).toEqual(["😀", "😆", "👋", "👍", "🤝", "🧑‍🤝‍🧑"]);
  });

  it("searches names, tags and :shortcodes:, best match first", () => {
    expect(searchEmoji(all, ":thumbsup:").map((e) => e.unicode)).toEqual(["👍"]);
    expect(searchEmoji(all, "+1").map((e) => e.unicode)).toEqual(["👍"]);
    expect(searchEmoji(all, "Wave").map((e) => e.unicode)).toEqual(["👋"]);
    // "grinning" is a shortcode for 😀 (exact), and starts 😆's name.
    expect(searchEmoji(all, "grinning").map((e) => e.unicode)).toEqual(["😀", "😆"]);
    expect(searchEmoji(all, "face").map((e) => e.unicode)).toEqual(["😀", "😆"]);
    expect(searchEmoji(all, "   ")).toEqual([]);
  });

  it("offers the five single skin tones, falling back when there are none", () => {
    const hand = all.find((e) => e.unicode === "👋")!;
    expect(withSkin(hand, 0)).toBe("👋");
    expect(withSkin(hand, 3)).toBe("👋🏽");
    expect(withSkin(all.find((e) => e.unicode === "👍")!, 3)).toBe("👍");
    expect(all.find((e) => e.unicode === "🤝")!.skins).toHaveLength(5);
    // Same-tone pairs count, indexed by their tone, not by the order given.
    const pair = all.find((e) => e.label === "people holding hands")!;
    expect(withSkin(pair, 1)).toBe("pair-1F3FB");
    expect(withSkin(pair, 5)).toBe("pair-1F3FF");
  });
});

describe("remembering", () => {
  beforeEach(() => localStorage.clear());

  it("keeps recent emoji newest first, once each, at most 24", () => {
    for (let i = 0; i < 30; i++) rememberEmoji(String.fromCodePoint(0x1f600 + i));
    rememberEmoji("😀");
    const recent = recentEmoji();
    expect(recent).toHaveLength(24);
    expect(recent[0]).toBe("😀");
    expect(recent.filter((u) => u === "😀")).toHaveLength(1);
  });

  it("ignores damaged saved values", () => {
    localStorage.setItem("aether.emoji.recent", '{"not":"a list"}');
    expect(recentEmoji()).toEqual([]);
    localStorage.setItem("aether.emoji.recent", "not json");
    expect(recentEmoji()).toEqual([]);
    localStorage.setItem("aether.emoji.recent", JSON.stringify(["👍", 5, "", "x".repeat(100)]));
    expect(recentEmoji()).toEqual(["👍"]);
    localStorage.setItem("aether.emoji.tone", "9");
    expect(savedTone()).toBe(0);
  });
});
