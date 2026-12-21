import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { MIN_SECTION_HEIGHT, SectionDivider, parsePrefs, useSectionPrefs } from "./RoomSections";
import { RoomSection } from "./Sidebar";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

/** A section list 400px tall in full, shown at `shown`px, with its divider. */
function Harness({ shown = 400 }: { shown?: number }) {
  const [prefs, set] = useSectionPrefs();
  const list = useRef<HTMLUListElement>(null);
  const h = prefs.people?.height;
  return (
    <>
      <ul
        ref={(el) => {
          list.current = el;
          if (el) {
            Object.defineProperty(el, "scrollHeight", { configurable: true, value: 400 });
            Object.defineProperty(el, "clientHeight", { configurable: true, value: h ?? shown });
          }
        }}
        data-testid="list"
        data-height={h ?? "auto"}
      />
      <SectionDivider label="People" list={list} height={h} onResize={(height) => set("people", { height })} />
    </>
  );
}
const height = () => screen.getByTestId("list").dataset.height;
const divider = () => screen.getByRole("separator", { name: "Resize People" });

describe("resizing a section", () => {
  it("drags to a height, remembered, never below a row, and back to full height past the end", () => {
    render(<Harness />);
    fireEvent.pointerDown(divider(), { button: 0, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(divider(), { clientY: 350, pointerId: 1 });
    expect(height()).toBe("250");
    fireEvent.pointerMove(divider(), { clientY: 0, pointerId: 1 });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    fireEvent.pointerMove(divider(), { clientY: 900, pointerId: 1 });
    expect(height()).toBe("auto");
    fireEvent.pointerMove(divider(), { clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(height()).toBe("300");
    expect(JSON.parse(localStorage.getItem("aether.sections")!)).toEqual({ people: { height: 300 } });
    cleanup();
    render(<Harness />);
    expect(height()).toBe("300");
  });

  it("resizes from the keyboard, and double-click lets it grow again", () => {
    render(<Harness />);
    fireEvent.keyDown(divider(), { key: "ArrowUp" });
    expect(height()).toBe("376");
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    fireEvent.doubleClick(divider());
    expect(height()).toBe("auto");
    expect(JSON.parse(localStorage.getItem("aether.sections")!)).toEqual({});
  });
});

describe("remembered settings", () => {
  it("keeps only well-formed ones, so nothing stored can hide a section", () => {
    expect(parsePrefs('{"people":{"height":0},"rooms":{"height":"0px","collapsed":"false"},"low":{"height":120,"collapsed":true}}')).toEqual({
      low: { height: 120, collapsed: true },
    });
    expect(parsePrefs('{"favorites":{"height":1e400}}')).toEqual({});
    expect(parsePrefs("[1]")).toEqual({});
    expect(parsePrefs("not json")).toEqual({});
    expect(parsePrefs('{"other":{"collapsed":true}}')).toEqual({});
  });

  it("still resizes when storage refuses to save", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceeded");
    });
    render(<Harness />);
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(height()).toBe(String(MIN_SECTION_HEIGHT));
    vi.restoreAllMocks();
  });

  it("reads out its size as a share of full height", () => {
    render(<Harness />);
    expect(divider().getAttribute("aria-valuenow")).toBe("100");
    expect(divider().getAttribute("aria-valuetext")).toBe("Full height");
    fireEvent.keyDown(divider(), { key: "Home" });
    expect(divider().getAttribute("aria-valuenow")).toBe(String(Math.round((MIN_SECTION_HEIGHT / 400) * 100)));
    expect(divider().getAttribute("aria-valuetext")).toBe(`${MIN_SECTION_HEIGHT} pixels`);
  });
});

describe("collapsing a section", () => {
  function section(props: { filtering?: boolean; collapsed?: boolean; onChange?: (c: unknown) => void } = {}) {
    return render(
      <ClientContext.Provider value={{} as MatrixClient}>
        <RoomSection
          group="people"
          items={[]}
          pref={{ collapsed: props.collapsed }}
          filtering={!!props.filtering}
          onChange={props.onChange ?? (() => {})}
          selectedId={null}
          onSelect={() => {}}
        />
      </ClientContext.Provider>,
    );
  }

  it("toggles from its heading, and shows everything while filtering", () => {
    const onChange = vi.fn();
    section({ onChange });
    const toggle = screen.getByRole("button", { name: "People" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith({ collapsed: true });
    cleanup();
    section({ collapsed: true });
    expect(screen.getByRole("button", { name: "People" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list")).toBeNull();
    cleanup();
    section({ collapsed: true, filtering: true });
    expect(screen.getByRole("list")).toBeTruthy();
    expect((screen.getByRole("button", { name: "People" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("separator")).toBeNull();
  });
});
