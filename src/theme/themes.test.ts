import { describe, expect, it } from "vitest";
import { THEMES } from "./themes";

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb color: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** CSS `color-mix(in srgb, a p%, b)`. */
function mix(a: string, p: number, b: string): string {
  const ch = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [ch(a), ch(b)];
  return "#" + x.map((c, i) => Math.round(c * p + y[i] * (1 - p)).toString(16).padStart(2, "0")).join("");
}

/** WCAG contrast ratio between two colors. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("contrast", () => {
  it("matches WCAG's figures", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
    expect(mix("#FF0000", 0.25, "#0000FF")).toBe("#4000bf");
  });
});

describe("themes", () => {
  const keys = Object.keys(THEMES[0].vars).sort();

  it("offers about twenty, dark and light, with distinct ids and names", () => {
    expect(THEMES.length).toBeGreaterThanOrEqual(20);
    expect(new Set(THEMES.map((t) => t.id)).size).toBe(THEMES.length);
    expect(new Set(THEMES.map((t) => t.name)).size).toBe(THEMES.length);
    expect(THEMES.some((t) => t.scheme === "dark")).toBe(true);
    expect(THEMES.some((t) => t.scheme === "light")).toBe(true);
  });

  // Text pairs need 4.5:1 (WCAG AA); the accent, used for focus rings and
  // selection outlines, needs 3:1 against the surfaces it's drawn on.
  for (const t of THEMES) {
    describe(t.name, () => {
      const v = t.vars;
      it("sets every color the app uses", () => {
        expect(Object.keys(v).sort()).toEqual(keys);
      });
      it.each([
        ["text on the background", "--text", "--bg"],
        ["text on a surface", "--text", "--surface"],
        ["text on a hovered surface", "--text", "--surface-hover"],
        ["muted text on the background", "--text-muted", "--bg"],
        ["muted text on a surface", "--text-muted", "--surface"],
        ["text on someone else's message", "--text", "--other-bubble"],
        ["text on your own message", "--own-bubble-text", "--own-bubble"],
        ["text on the accent", "--on-accent", "--accent"],
        ["a danger button's text", "--on-danger", "--danger"],
        ["danger text on a surface", "--danger", "--surface"],
        ["danger text on the background", "--danger", "--bg"],
        // The accent is also small text: links, pinned labels, thread reply counts, text buttons.
        ["accent text on the background", "--accent", "--bg"],
        ["accent text on the sidebar", "--accent", "--bg-elev"],
        ["accent text on a surface", "--accent", "--surface"],
        ["accent text on a hovered surface", "--accent", "--surface-hover"],
        ["accent text on someone else's message", "--accent", "--other-bubble"],
        ...[1, 2, 3, 4, 5, 6].map((i) => [`initials on avatar color ${i}`, "--avatar-ink", `--avatar-${i}`]),
      ])("%s is readable", (_what, fg, bg) => {
        expect(contrast(v[fg], v[bg])).toBeGreaterThanOrEqual(4.5);
      });
      it("keeps text readable on tinted backgrounds", () => {
        // .banner: color-mix(in srgb, var(--danger) 22%, var(--surface))
        expect(contrast(v["--text"], mix(v["--danger"], 0.22, v["--surface"]))).toBeGreaterThanOrEqual(4.5);
        // .reaction.mine: color-mix(in srgb, var(--accent) 18%, var(--surface))
        expect(contrast(v["--text"], mix(v["--accent"], 0.18, v["--surface"]))).toBeGreaterThanOrEqual(4.5);
      });
      it("has an accent that stands out from surfaces", () => {
        expect(contrast(v["--accent"], v["--surface"])).toBeGreaterThanOrEqual(3);
        expect(contrast(v["--accent"], v["--bg-elev"])).toBeGreaterThanOrEqual(3);
      });
    });
  }
});

describe("the stylesheets", () => {
  const sheets = import.meta.glob("../styles/*.css", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  // Set from code rather than a theme or the CSS itself.
  const fromCode = new Set([
    "--font-body", "--font-code", "--font-display", "--text-scale", // appearance.tsx
    "--sidebar-width", // Shell.tsx
    "--app-height", // keyboard.ts
    "--app-offset", // keyboard.ts
    "--sender-c", // Message.tsx
    "--avatar-c", // Avatar.tsx
    "--swipe-fade", // the image viewer's swipe to close
  ]);

  it("use only variables that something defines, so no theme falls back to a color it can't set", () => {
    const css = Object.values(sheets).join("\n");
    expect(css.length).toBeGreaterThan(1000);
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
    const declared = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const themed = new Set(Object.keys(THEMES[0].vars));
    const undefinedVars = [...used].filter((v) => !declared.has(v) && !themed.has(v) && !fromCode.has(v));
    expect(undefinedVars).toEqual([]);
  });

  it("draw no fixed white or black text except on the image viewer's dark scrim", () => {
    const fixed = Object.entries(sheets).flatMap(([file, css]) =>
      [...css.matchAll(/([^{}]+)\{[^}]*?(?:^|[;{\s])color:\s*(#fff(?:fff)?|white|#000(?:000)?|black)\b/gim)]
        .map((m) => `${file}: ${m[1].trim()}`)
        .filter((rule) => !/lightbox/.test(rule)),
    );
    expect(fixed).toEqual([]);
  });
});
