import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { matchTheme } from "../native";
import { BODY_FONTS, CODE_FONTS, DISPLAY_FONTS, THEMES, fontStack, type Layout, type Theme } from "./themes";

const STORAGE_KEY = "aether.appearance";

export interface Appearance {
  themeId: string;
  layout: Layout;
  textScale: number; // 0.9 – 1.2
  /** Ids from DISPLAY_FONTS, BODY_FONTS and CODE_FONTS, or CUSTOM_FONT. */
  displayFont: string;
  bodyFont: string;
  codeFont: string;
  /** The names of fonts of your own, for CUSTOM_FONT. */
  customDisplayFont: string;
  customBodyFont: string;
  customCodeFont: string;
  /** Show a card under a message's first link (in unencrypted rooms). */
  linkPreviews: boolean;
}

const DEFAULTS: Appearance = {
  themeId: "aether",
  layout: "bubbles",
  textScale: 1,
  displayFont: DISPLAY_FONTS[0].id,
  bodyFont: BODY_FONTS[0].id,
  codeFont: CODE_FONTS[0].id,
  customDisplayFont: "",
  customBodyFont: "",
  customCodeFont: "",
  linkPreviews: true,
};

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
    root.style.setProperty("--font-display", fontStack(DISPLAY_FONTS, appearance.displayFont, appearance.customDisplayFont));
    root.style.setProperty("--font-body", fontStack(BODY_FONTS, appearance.bodyFont, appearance.customBodyFont));
    root.style.setProperty("--font-code", fontStack(CODE_FONTS, appearance.codeFont, appearance.customCodeFont));
    root.style.setProperty("--text-scale", String(appearance.textScale));
    // An installed app's title bar takes its color from theme-color.
    const bg = theme.vars["--bg"];
    if (bg) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
    root.style.colorScheme = theme.scheme;
    matchTheme(theme.scheme === "dark", bg);
    root.dataset.layout = appearance.layout;
    root.dataset.theme = theme.id;
  }, [
    theme,
    appearance.layout,
    appearance.textScale,
    appearance.displayFont,
    appearance.bodyFont,
    appearance.codeFont,
    appearance.customDisplayFont,
    appearance.customBodyFont,
    appearance.customCodeFont,
  ]);

  const value: AppearanceContextValue = {
    ...appearance,
    theme,
    update: (patch) => setAppearance((a) => ({ ...a, ...patch })),
  };
  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

/** Whether link previews are on; on by default, also outside the provider. */
export function useLinkPreviewsOn(): boolean {
  return useContext(AppearanceContext)?.linkPreviews ?? DEFAULTS.linkPreviews;
}

export function useAppearance() {
  const ctx = useContext(AppearanceContext);
  if (!ctx) throw new Error("useAppearance outside AppearanceProvider");
  return ctx;
}
