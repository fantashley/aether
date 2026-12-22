import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { FileDrop, guardDrops } from "./FileDrop";

const file = (name: string) => new File(["x"], name, { type: "image/png" });
const item = (f: File, isDirectory = false) => ({ kind: "file", getAsFile: () => f, webkitGetAsEntry: () => ({ isDirectory }) });
const holding = (items: unknown[], types = ["Files"]) => ({ dataTransfer: { types, items, files: [], dropEffect: "" } });

const room = vi.fn();
const thread = vi.fn();
let unguard = () => {};
beforeEach(() => {
  room.mockClear();
  thread.mockClear();
  unguard = guardDrops();
  render(
    <>
      <nav>list</nav>
      <section className="room" data-testid="room">
        <p>messages</p>
        <img alt="shown" />
        <div role="dialog">dialog</div>
        <div className="drawer-scrim">dimmed</div>
        <a href="#x">link</a>
        <aside className="thread-panel" data-testid="thread">
          <p>replies</p>
          <FileDrop onFiles={thread} />
        </aside>
        <FileDrop onFiles={room} />
      </section>
    </>,
  );
});
afterEach(() => {
  unguard();
  cleanup();
});
const marked = (id: string) => screen.getByTestId(id).hasAttribute("data-dropping");

describe("dropping files", () => {
  it("takes them for the conversation they're dropped on, showing it meanwhile", () => {
    const a = file("a.png");
    expect(fireEvent.dragOver(screen.getByText("messages"), holding([item(a)]))).toBe(false);
    expect([marked("room"), marked("thread")]).toEqual([true, false]);
    fireEvent.drop(screen.getByText("messages"), holding([item(a)]));
    expect(room).toHaveBeenCalledWith([a], false);
    expect(thread).not.toHaveBeenCalled();
    expect(marked("room")).toBe(false);
  });

  it("takes them for the thread when dropped there, not the room around it", () => {
    fireEvent.dragOver(screen.getByText("messages"), holding([]));
    fireEvent.dragOver(screen.getByText("replies"), holding([]));
    expect([marked("room"), marked("thread")]).toEqual([false, true]);
    fireEvent.drop(screen.getByText("replies"), holding([item(file("a.png"))]));
    expect(thread).toHaveBeenCalledTimes(1);
    expect(room).not.toHaveBeenCalled();
  });

  it("stops showing it when they're taken away again", () => {
    fireEvent.dragOver(screen.getByText("messages"), holding([]));
    fireEvent.dragLeave(screen.getByTestId("room"));
    expect(marked("room")).toBe(false);
  });

  it("leaves folders out, and says so", () => {
    const a = file("a.png");
    fireEvent.drop(screen.getByText("messages"), holding([item(file("folder"), true), item(a)]));
    expect(room).toHaveBeenCalledWith([a], true);
  });

  it("leaves dragged text, and pictures from the page itself, alone", () => {
    expect(fireEvent.dragOver(screen.getByText("messages"), holding([], ["text/plain"]))).toBe(true);
    fireEvent.drop(screen.getByText("messages"), holding([], ["text/plain"]));
    fireEvent.dragStart(screen.getByAltText("shown"));
    fireEvent.drop(screen.getByText("messages"), holding([item(file("shown.png"))]));
    expect(room).not.toHaveBeenCalled();
    fireEvent.dragEnd(screen.getByAltText("shown"));
    fireEvent.drop(screen.getByText("messages"), holding([item(file("a.png"))]));
    expect(room).toHaveBeenCalledTimes(1);
  });

  it("takes files again after something dragged from the page has gone from it", () => {
    fireEvent.dragStart(screen.getByText("link"));
    screen.getByText("link").remove(); // Its message was deleted: no dragend is heard.
    fireEvent.drop(screen.getByText("messages"), holding([item(file("a.png"))]));
    expect(room).toHaveBeenCalledTimes(1);
  });

  it("keeps files dropped anywhere else from opening in place of the app", () => {
    for (const at of ["list", "dialog", "dimmed"]) {
      const drop = createEvent.drop(screen.getByText(at), holding([item(file("a.png"))]));
      fireEvent(screen.getByText(at), drop);
      expect(drop.defaultPrevented).toBe(true);
    }
    expect(room).not.toHaveBeenCalled();
  });
});
