import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DISMISS_DISTANCE, MessageSheet, quickReactions, type SheetAction } from "./MessageSheet";

afterEach(cleanup);

function setup(over: { mine?: string[]; actions?: SheetAction[] } = {}) {
  const onReact = vi.fn();
  const onMoreReactions = vi.fn();
  const onClose = vi.fn();
  const onReply = vi.fn();
  const onDelete = vi.fn();
  const opener = document.createElement("button");
  document.body.appendChild(opener);
  const r = render(
    <MessageSheet
      sender="Ann"
      preview="See you at noon"
      reactions={["👍", "❤️", "😂"]}
      mine={(k) => (over.mine ?? []).includes(k)}
      onReact={onReact}
      onMoreReactions={onMoreReactions}
      actions={over.actions ?? [
        { label: "Reply", icon: "reply", onSelect: onReply },
        { label: "Delete", icon: "delete", onSelect: onDelete, danger: true },
      ]}
      onClose={onClose}
      returnFocus={opener}
    />,
  );
  return { ...r, onReact, onMoreReactions, onClose, onReply, onDelete, opener };
}

describe("the message sheet", () => {
  it("shows the message, quick reactions and actions, with Delete last", () => {
    setup();
    const sheet = screen.getByRole("dialog", { name: "Message actions" });
    expect(sheet.textContent).toContain("Ann");
    expect(sheet.textContent).toContain("See you at noon");
    const quick = screen.getByRole("group", { name: "Quick reactions" });
    expect([...quick.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "React with 👍", "React with ❤️", "React with 😂", "More reactions",
    ]);
    const labels = [...sheet.querySelectorAll(".sheet-action")].map((b) => b.textContent);
    expect(labels).toEqual(["Reply", "Delete"]);
  });

  it("focuses the sheet itself, not an item, so nothing starts out chosen", () => {
    setup();
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Message actions" }));
  });

  it("reacts with one tap and closes", () => {
    const { onReact, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "React with ❤️" }));
    expect(onReact).toHaveBeenCalledWith("❤️");
    expect(onClose).toHaveBeenCalled();
  });

  it("marks reactions you've already made, so a tap takes yours back", () => {
    setup({ mine: ["👍"] });
    const b = screen.getByRole("button", { name: "Remove your 👍 reaction" });
    expect(b.getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the full picker and runs actions, closing each time", () => {
    const { onMoreReactions, onReply, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "More reactions" }));
    expect(onMoreReactions).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onReply).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("ignores the lift of the finger that opened it, on whatever is under that", () => {
    const { onReply, onClose } = setup();
    const reply = screen.getByRole("button", { name: "Reply" });
    fireEvent.click(reply, { detail: 1 });
    expect(onReply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(reply);
    fireEvent.click(reply, { detail: 1 });
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it("closes on a press outside, and on Escape", () => {
    const { onClose } = setup();
    fireEvent.pointerDown(document.querySelector(".sheet-scrim")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Message actions" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes when pulled down far enough, and springs back otherwise", () => {
    const { onClose } = setup();
    const grab = document.querySelector(".sheet-grab")!;
    const sheet = screen.getByRole("dialog", { name: "Message actions" });
    const at = (y: number) => ({ isPrimary: true, pointerId: 3, clientY: y });
    fireEvent.pointerDown(grab, at(100));
    fireEvent.pointerMove(grab, at(100 + DISMISS_DISTANCE - 20));
    expect(sheet.style.transform).toBe(`translateY(${DISMISS_DISTANCE - 20}px)`);
    fireEvent.pointerUp(grab, at(100 + DISMISS_DISTANCE - 20));
    expect(onClose).not.toHaveBeenCalled();
    expect(sheet.style.transform).toBe("");
    fireEvent.pointerDown(grab, at(100));
    fireEvent.pointerMove(grab, at(100 + DISMISS_DISTANCE + 5));
    fireEvent.pointerUp(grab, at(100 + DISMISS_DISTANCE + 5));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("gives focus back to a message article (tabIndex -1, as Message renders it) when it closes", () => {
    const article = document.createElement("article");
    article.tabIndex = -1;
    document.body.appendChild(article);
    const { unmount } = render(
      <MessageSheet sender="Ann" preview="" reactions={[]} mine={() => false} onReact={() => {}} onMoreReactions={() => {}} actions={[]} onClose={() => {}} returnFocus={article} />,
    );
    unmount();
    expect(document.activeElement).toBe(article);
    article.remove();
  });

  it("gives focus back to the message when it closes", () => {
    const { unmount, opener } = setup();
    unmount();
    expect(document.activeElement).toBe(opener);
  });
});

describe("quick reactions", () => {
  it("puts recent ones first, fills with the usual ones, without repeats, six in all", () => {
    expect(quickReactions(["🔥", "👍"], ["👍", "❤️", "😂", "🎉", "😮", "🙏"])).toEqual(["🔥", "👍", "❤️", "😂", "🎉", "😮"]);
    expect(quickReactions([], ["👍", "❤️"])).toEqual(["👍", "❤️"]);
  });
});
