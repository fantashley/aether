import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { BODY_FONTS, DISPLAY_FONTS, THEMES, fontChoice, type Layout, type Theme } from "./themes";

const STORAGE_KEY = "aether.appearance";

export interface Appearance {
  themeId: string;
  layout: Layout;
  textScale: number; // 0.9 – 1.2
  /** Ids from DISPLAY_FONTS and BODY_FONTS. */
  displayFont: string;
  bodyFont: string;
}

const DEFAULTS: Appearance = { themeId: "aether", layout: "bubbles", textScale: 1, displayFont: DISPLAY_FONTS[0].id, bodyFont: BODY_FONTS[0].id };

interface AppearanceContextValue extends Appearance {
  theme: Theme;
  update(patch: Partial<Appearance>): void;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

function load(): Appearance {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") };
  } catch {
    return DEFAULTS;
  }
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [appearance, setAppearance] = useState<Appearance>(load);
  const theme = THEMES.find((t) => t.id === appearance.themeId) ?? THEMES[0];

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appearance));
  }, [appearance]);

  useEffect(() => {
    const root = document.documentElement;
    for (const [k, v] of Object.entries(theme.vars)) root.style.setProperty(k, v);
    root.style.setProperty("--font-display", fontChoice(DISPLAY_FONTS, appearance.displayFont).stack);
    root.style.setProperty("--font-body", fontChoice(BODY_FONTS, appearance.bodyFont).stack);
    root.style.setProperty("--text-scale", String(appearance.textScale));
    // An installed app's title bar takes its color from theme-color.
    const bg = theme.vars["--bg"];
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
    root.style.colorScheme = theme.scheme;
    root.dataset.layout = appearance.layout;
    root.dataset.theme = theme.id;
  }, [theme, appearance.layout, appearance.textScale, appearance.displayFont, appearance.bodyFont]);

  const value: AppearanceContextValue = {
    ...appearance,
    theme,
    update: (patch) => setAppearance((a) => ({ ...a, ...patch })),
  };
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const ctx = useContext(AppearanceContext);
  if (!ctx) throw new Error("useAppearance outside AppearanceProvider");
  return ctx;
}
