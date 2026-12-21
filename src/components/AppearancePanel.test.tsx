import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AppearanceProvider } from "../theme/appearance";
import { BODY_FONTS, CODE_FONTS, DISPLAY_FONTS, cleanFontName, fontChoice } from "../theme/themes";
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

describe("a font of your own (#140)", () => {
  const ownName = (group: string) => within(screen.getByRole("group", { name: group })).getByLabelText<HTMLInputElement>(/your own font's name/);
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).queryLocalFonts;
  });

  it("uses any installed font by name, falling back to the default, and remembers it", () => {
    panel();
    fireEvent.change(ownName("Text font"), { target: { value: "MonoLisa" } });
    expect(root().getPropertyValue("--font-body")).toBe(`"MonoLisa", ${BODY_FONTS[0].stack}`);
    expect(font("Text font", "MonoLisa").checked).toBe(true);
    expect(font("Text font", "Atkinson Hyperlegible").checked).toBe(false);
    // Heading font unchanged.
    expect(root().getPropertyValue("--font-display")).toBe(DISPLAY_FONTS[0].stack);
    cleanup();
    panel();
    expect(ownName("Text font").value).toBe("MonoLisa");
    expect(font("Text font", "MonoLisa").checked).toBe(true);
    // Back to a listed one, and the name stays for later.
    fireEvent.click(font("Text font", "Inter"));
    expect(root().getPropertyValue("--font-body")).toBe(fontChoice(BODY_FONTS, "inter").stack);
    fireEvent.click(font("Text font", "MonoLisa"));
    expect(root().getPropertyValue("--font-body")).toBe(`"MonoLisa", ${BODY_FONTS[0].stack}`);
  });

  it("sets the code font too", () => {
    panel();
    expect(root().getPropertyValue("--font-code")).toBe(CODE_FONTS[0].stack);
    fireEvent.change(ownName("Code font"), { target: { value: "MonoLisa" } });
    expect(root().getPropertyValue("--font-code")).toBe(`"MonoLisa", ${CODE_FONTS[0].stack}`);
  });

  it("can't break out of the CSS with what's typed", () => {
    expect(cleanFontName('Mono"; } body { display: none')).toBe("Mono body display: none");
    expect(cleanFontName("  Mono\\Lisa\n ")).toBe("MonoLisa");
    expect(cleanFontName(42)).toBe("");
    panel();
    fireEvent.change(ownName("Heading font"), { target: { value: 'X"; color: red' } });
    expect(root().getPropertyValue("--font-display")).toBe(`"X color: red", ${DISPLAY_FONTS[0].stack}`);
  });

  it("falls back to the default when the stored name is empty or not a name", () => {
    localStorage.setItem("aether.appearance", JSON.stringify({ bodyFont: "custom", customBodyFont: "", displayFont: "custom", customDisplayFont: { x: 1 } }));
    panel();
    expect(root().getPropertyValue("--font-body")).toBe(BODY_FONTS[0].stack);
    expect(root().getPropertyValue("--font-display")).toBe(DISPLAY_FONTS[0].stack);
    expect(font("Text font", "Atkinson Hyperlegible").checked).toBe(true);
  });

  it("says when no font by that name is installed", () => {
    // Text measures the same in any font: nothing by that name.
    let installed = false;
    let sameGenerics = false;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      const generic = (f: string) => (sameGenerics ? 100 : f.endsWith("monospace") ? 90 : f.endsWith("sans-serif") ? 100 : 110);
      const ctx = { font: "", measureText: () => ({ width: installed && ctx.font.includes('"') ? 120 : generic(ctx.font) }) };
      return ctx as never;
    });
    panel();
    fireEvent.change(ownName("Text font"), { target: { value: "Nope Sans" } });
    expect(screen.getByText("This font may not be installed: its letters look like the fallback's. Check the name.")).toBeTruthy();
    installed = true;
    fireEvent.change(ownName("Text font"), { target: { value: "MonoLisa" } });
    expect(screen.queryByText("This font may not be installed: its letters look like the fallback's. Check the name.")).toBeNull();
    // Where every generic font is the same one, it can't be told: no warning.
    installed = false;
    sameGenerics = true;
    fireEvent.change(ownName("Text font"), { target: { value: "Nope Sans" } });
    expect(screen.queryByText("This font may not be installed: its letters look like the fallback's. Check the name.")).toBeNull();
  });

  it("goes back to the default when the name is cleared, and stays there", () => {
    panel();
    fireEvent.change(ownName("Text font"), { target: { value: "MonoLisa" } });
    fireEvent.change(ownName("Text font"), { target: { value: "" } });
    expect(root().getPropertyValue("--font-body")).toBe(BODY_FONTS[0].stack);
    expect(font("Text font", "Atkinson Hyperlegible").checked).toBe(true);
    cleanup();
    panel();
    expect(ownName("Text font").value).toBe("");
    expect(root().getPropertyValue("--font-body")).toBe(BODY_FONTS[0].stack);
    // Clearing it while another font is chosen leaves that one.
    fireEvent.click(font("Text font", "Inter"));
    fireEvent.change(ownName("Text font"), { target: { value: "MonoLisa" } });
    fireEvent.click(font("Text font", "Inter"));
    fireEvent.change(ownName("Text font"), { target: { value: " " } });
    expect(root().getPropertyValue("--font-body")).toBe(fontChoice(BODY_FONTS, "inter").stack);
  });

  it("trusts the browser's list of installed fonts over measuring", async () => {
    // Measures like the fallbacks (no Latin letters, say), but it's installed.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      const ctx = { font: "", measureText: () => ({ width: ctx.font.endsWith("monospace") ? 90 : ctx.font.endsWith("sans-serif") ? 100 : 110 }) };
      return ctx as never;
    });
    (window as unknown as Record<string, unknown>).queryLocalFonts = vi.fn(async () => [{ family: "Icon Font" }]);
    panel();
    const group = within(screen.getByRole("group", { name: "Text font" }));
    fireEvent.change(ownName("Text font"), { target: { value: "Icon Font" } });
    expect(group.getByText(/may not be installed/)).toBeTruthy();
    await act(async () => fireEvent.click(group.getByRole("button", { name: "Browse installed fonts" })));
    expect(group.queryByText(/may not be installed/)).toBeNull();
  });

  it("lists installed fonts where the browser can", async () => {
    panel();
    expect(screen.queryByRole("button", { name: "Browse installed fonts" })).toBeNull();
    cleanup();
    (window as unknown as Record<string, unknown>).queryLocalFonts = vi.fn(async () => [{ family: "MonoLisa" }, { family: "Arial" }, { family: "MonoLisa" }]);
    panel();
    const group = within(screen.getByRole("group", { name: "Text font" }));
    await act(async () => fireEvent.click(group.getByRole("button", { name: "Browse installed fonts" })));
    const list = document.getElementById(ownName("Text font").getAttribute("list")!)!;
    expect([...list.querySelectorAll("option")].map((o) => o.value)).toEqual(["Arial", "MonoLisa"]);
  });
});
