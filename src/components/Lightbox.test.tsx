import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

vi.mock("../matrix/media", async (actual) => ({
  ...(await actual<typeof import("../matrix/media")>()),
  useMxcMedia: () => ({ status: "ready", url: "blob:full", broken: () => {} }),
  downloadMxc: vi.fn(async () => {}),
  canCopyImages: () => true,
  copyImageMxc: vi.fn(async () => {}),
}));
const media = await import("../matrix/media");

const { Lightbox } = await import("./Message");

let natural = { w: 4000, h: 3000 };
beforeEach(() => {
  natural = { w: 4000, h: 3000 };
  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => natural.w });
  Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => natural.h });
});
afterEach(cleanup);

function open() {
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={{} as MatrixClient}>
      <Lightbox mxc="mxc://hs/abc" alt="photo.jpg" onClose={onClose} />
    </ClientContext.Provider>,
  );
  const img = screen.getByAltText("photo.jpg");
  fireEvent.load(img);
  const stage = () => img.closest(".lightbox-stage")!;
  return { onClose, img, stage };
}

describe("image viewer", () => {
  it("opens fitted to the screen, and zooms a large image to actual size and back", () => {
    const { img, stage, onClose } = open();
    expect(stage().classList).toContain("fit");
    fireEvent.click(img);
    expect(stage().classList).toContain("actual");
    fireEvent.click(screen.getByRole("button", { name: "Fit to screen" }));
    expect(stage().classList).toContain("fit");
    fireEvent.keyDown(window, { key: "+" });
    expect(stage().classList).toContain("actual");
    fireEvent.keyDown(window, { key: "-" });
    expect(stage().classList).toContain("fit");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers no zoom for an image that already fits", () => {
    natural = { w: 200, h: 100 };
    const { img, stage, onClose } = open();
    expect(screen.queryByRole("button", { name: "Actual size" })).toBeNull();
    fireEvent.click(img);
    expect(stage().classList).toContain("fit");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("moves a full-size image by dragging, without the drag counting as a click", async () => {
    const { img, stage, onClose } = open();
    fireEvent.click(img);
    const s = stage() as HTMLDivElement;
    fireEvent.pointerDown(s, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(s, { clientX: 250, clientY: 280 });
    fireEvent.pointerUp(s);
    fireEvent.click(img);
    expect(s.classList).toContain("actual");
    expect(onClose).not.toHaveBeenCalled();
    await act(() => new Promise((r) => setTimeout(r, 0)));
    // A plain click afterwards fits it again.
    fireEvent.click(img);
    expect(s.classList).toContain("fit");
  });

  it("treats a drag on the fitted image that ends on the backdrop as no click", () => {
    const { img, stage, onClose } = open();
    const s = stage() as HTMLDivElement;
    fireEvent.pointerDown(img, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(s, { clientX: 360, clientY: 300 });
    fireEvent.pointerUp(s);
    // The browser sends the click to the common ancestor.
    fireEvent.click(img.parentElement!);
    fireEvent.click(img);
    expect(onClose).not.toHaveBeenCalled();
    expect(s.classList).toContain("fit");
  });

  it("treats a drag that ends over the toolbar as no click", () => {
    const { img, stage, onClose } = open();
    const tools = document.querySelector(".lightbox-tools")!;
    fireEvent.pointerDown(img, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(tools, { clientX: 900, clientY: 20 });
    fireEvent.pointerUp(tools);
    // The browser sends the click to the common ancestor, the viewer itself.
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    expect(stage().classList).toContain("fit");
  });

  it("closes on the backdrop, the close button, or Escape", () => {
    const { onClose } = open();
    fireEvent.click(screen.getByRole("dialog"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("says on screen whether Copy image worked, since touchscreens show no tooltips", async () => {
    open();
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Copy image" }));
    await act(async () => {});
    expect(status.textContent).toBe("Image copied");
    vi.mocked(media.copyImageMxc).mockRejectedValueOnce(new Error("no"));
    fireEvent.click(screen.getByRole("button", { name: /copied|Copy image/ }));
    await act(async () => {});
    expect(status.textContent).toBe("Couldn't copy the image.");
  });
});
