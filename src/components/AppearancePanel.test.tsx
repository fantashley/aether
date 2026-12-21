import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AppearanceProvider } from "../theme/appearance";
import { BODY_FONTS, DISPLAY_FONTS, fontChoice } from "../theme/themes";
import { AppearancePanel } from "./AppearancePanel";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const panel = () =>
  render(
    <AppearanceProvider>
      <AppearancePanel onClose={() => {}} />
    </AppearanceProvider>,
  );
const root = () => document.documentElement.style;
const font = (group: string, name: string) =>
  within(screen.getByRole("group", { name: group })).getByRole<HTMLInputElement>("radio", { name: new RegExp(`^${name}`) });

describe("choosing fonts", () => {
  it("starts with the defaults", () => {
    panel();
    expect(root().getPropertyValue("--font-display")).toBe(DISPLAY_FONTS[0].stack);
    expect(root().getPropertyValue("--font-body")).toBe(BODY_FONTS[0].stack);
    expect(font("Heading font", "Bricolage Grotesque").checked).toBe(true);
    expect(font("Text font", "Atkinson Hyperlegible").checked).toBe(true);
  });

  it("sets heading and text fonts separately, and remembers them", () => {
    panel();
    fireEvent.click(font("Heading font", "Fraunces"));
    fireEvent.click(font("Text font", "System"));
    expect(root().getPropertyValue("--font-display")).toBe(fontChoice(DISPLAY_FONTS, "fraunces").stack);
    expect(root().getPropertyValue("--font-body")).toBe(fontChoice(BODY_FONTS, "system").stack);
    expect(font("Heading font", "System").checked).toBe(false);
    cleanup();
    panel();
    expect(font("Heading font", "Fraunces").checked).toBe(true);
    expect(font("Text font", "System").checked).toBe(true);
  });

  it("falls back to the default for an unknown stored font", () => {
    localStorage.setItem("aether.appearance", JSON.stringify({ displayFont: "comic", bodyFont: 3 }));
    panel();
    expect(root().getPropertyValue("--font-display")).toBe(DISPLAY_FONTS[0].stack);
    expect(root().getPropertyValue("--font-body")).toBe(BODY_FONTS[0].stack);
    expect(font("Text font", "Atkinson Hyperlegible").checked).toBe(true);
  });

  it("names each font in itself", () => {
    panel();
    const name = screen.getAllByText("Source Serif 4")[0];
    expect(name.style.fontFamily).toContain("Source Serif 4 Variable");
  });
});
