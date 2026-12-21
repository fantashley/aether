import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EmojiPicker } from "./EmojiPicker";

afterEach(cleanup);
beforeEach(() => localStorage.clear());

function open(props: { stayOpen?: boolean } = {}) {
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<EmojiPicker anchor={anchor} onPick={onPick} onClose={onClose} {...props} />);
  return { anchor, onPick, onClose };
}

describe("emoji picker", () => {
  it("loads every emoji, and picks one", async () => {
    const { onPick, onClose } = open();
    // The real data set: well over a thousand.
    await waitFor(() => expect(screen.getAllByRole("button", { name: /./ }).length).toBeGreaterThan(1500));
    fireEvent.click(screen.getByRole("button", { name: "red heart" }));
    expect(onPick).toHaveBeenCalledWith("❤️");
    expect(onClose).toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("aether.emoji.recent")!)).toEqual(["❤️"]);
  });

  it("finds by search, and Enter picks the best match", async () => {
    const { onPick } = open({ stayOpen: true });
    await waitFor(() => screen.getByRole("button", { name: "red heart" }));
    const search = screen.getByRole("searchbox", { name: "Search emoji" });
    fireEvent.change(search, { target: { value: ":thumbsup:" } });
    expect(screen.getByRole("button", { name: "thumbs up" })).toBeTruthy();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("👍");
  });

  it("puts an exact :shortcode: first, ahead of emoji that merely carry it as a tag", async () => {
    const { onPick } = open({ stayOpen: true });
    await waitFor(() => screen.getByRole("button", { name: "red heart" }));
    const search = screen.getByRole("searchbox", { name: "Search emoji" });
    for (const [q, want] of [
      [":heart:", "❤️"],
      [":fire:", "🔥"],
      [":joy:", "😂"],
      ["heart", "❤️"],
    ]) {
      fireEvent.change(search, { target: { value: q } });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(onPick).toHaveBeenLastCalledWith(want);
    }
  });

  it("returns focus where the caller asks on Escape", () => {
    const { onClose } = open();
    cleanup();
    const anchor = document.createElement("button");
    const box = document.createElement("textarea");
    document.body.append(anchor, box);
    render(<EmojiPicker anchor={anchor} returnFocus={box} onPick={() => {}} onClose={onClose} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(box);
  });

  it("uses the chosen skin tone, and remembers it", async () => {
    const { onPick } = open({ stayOpen: true });
    await waitFor(() => screen.getByRole("button", { name: "waving hand" }));
    fireEvent.click(screen.getByRole("radio", { name: "Skin tone 5" }));
    fireEvent.click(screen.getByRole("button", { name: "waving hand" }));
    expect(onPick).toHaveBeenCalledWith("👋🏿");
    expect(localStorage.getItem("aether.emoji.tone")).toBe("5");
  });

  it("closes on Escape or a click outside, but not on its own button", async () => {
    const { anchor, onClose } = open();
    fireEvent.pointerDown(anchor);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("on a touch screen (#203)", () => {
  const coarse = (on: boolean) =>
    vi.spyOn(window, "matchMedia").mockImplementation(((q: string) => ({ matches: on && q === "(pointer: coarse)", media: q })) as unknown as typeof window.matchMedia);
  afterEach(() => vi.restoreAllMocks());

  it("doesn't put the cursor in search, so no keyboard hides the message box", () => {
    if (!window.matchMedia) window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;
    coarse(true);
    open({ stayOpen: true });
    expect(document.activeElement).not.toBe(screen.getByRole("searchbox", { name: "Search emoji" }));
  });

  it("still does with a mouse", () => {
    if (!window.matchMedia) window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;
    coarse(false);
    open({ stayOpen: true });
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search emoji" }));
  });

  it("takes focus once, not again when the page re-renders it (a pick changing the message box)", () => {
    if (!window.matchMedia) window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;
    coarse(false);
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const box = document.createElement("textarea");
    document.body.append(box);
    const { rerender } = render(<EmojiPicker anchor={anchor} stayOpen onPick={() => {}} onClose={() => {}} />);
    box.focus();
    rerender(<EmojiPicker anchor={anchor} stayOpen onPick={() => {}} onClose={() => {}} />);
    expect(document.activeElement).toBe(box);
  });

  it("puts the keyboard away after a pick from search, staying open", async () => {
    if (!window.matchMedia) window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;
    coarse(true);
    const { onPick, onClose } = open({ stayOpen: true });
    await waitFor(() => screen.getByRole("button", { name: "red heart" }));
    const search = screen.getByRole("searchbox", { name: "Search emoji" });
    search.focus();
    fireEvent.change(search, { target: { value: "heart" } });
    fireEvent.click(screen.getByRole("button", { name: "red heart" }));
    expect(onPick).toHaveBeenCalledWith("❤️");
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(search);
  });
});

describe("quick choices", () => {
  it("shows them along the top, and picks one in a click", async () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);
    const onPick = vi.fn();
    render(<EmojiPicker anchor={anchor} onPick={onPick} onClose={() => {}} quick={["👍", "🎉"]} />);
    fireEvent.click(await screen.findByRole("button", { name: "React with 🎉" }));
    expect(onPick).toHaveBeenCalledWith("🎉");
  });
});

describe("recently used", () => {
  it("leaves out ones this system can't draw, keeping the rest", async () => {
    localStorage.clear();
    const { rememberEmoji } = await import("../matrix/emoji");
    rememberEmoji("🎉");
    rememberEmoji("\u{10FFFD}"); // not an emoji at all: stands in for one too new to draw
    const anchor = document.createElement("button");
    document.body.append(anchor);
    render(<EmojiPicker anchor={anchor} onPick={() => {}} onClose={() => {}} />);
    const section = await waitFor(() => {
      const s = document.querySelector("#emoji-recent");
      expect(s?.querySelectorAll("button").length).toBe(1);
      return s!;
    });
    expect(section.textContent).toContain("🎉");
  });
});
