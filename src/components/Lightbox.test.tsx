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

const { Lightbox, zoomStep, MAX_ZOOM } = await import("./Message");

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
    fireEvent.keyDown(window, { key: "0" });
    expect(stage().classList).toContain("fit");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("zooms in steps between fitted and twice actual size (#210)", () => {
    // jsdom's window is 1024 × 768: a 4000 × 3000 image fits at 22.9%.
    const { img, stage } = open();
    const level = () => screen.getByRole("button", { name: /Actual size|Fit to screen/ }).textContent;
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    const zoomOut = screen.getByRole("button", { name: "Zoom out" });
    expect(level()).toBe("23%");
    expect(zoomOut).toHaveProperty("disabled", true);
    fireEvent.click(zoomIn);
    expect(stage().classList).toContain("actual");
    expect(level()).toBe("34%");
    // Actual size is always a stop, on the way in and out.
    const seen = [level()];
    while (!(zoomIn as HTMLButtonElement).disabled) {
      fireEvent.click(zoomIn);
      seen.push(level());
    }
    expect(seen).toContain("100%");
    expect(seen.at(-1)).toBe(`${MAX_ZOOM * 100}%`);
    expect(img.style.width).toBe(`${4000 * MAX_ZOOM}px`);
    const out = [];
    while (stage().classList.contains("actual")) {
      fireEvent.keyDown(window, { key: "-" });
      out.push(level());
    }
    expect(out).toContain("100%");
    expect(out.at(-1)).toBe("23%");
  });

  it("zooms around the pointer with ctrl or ⌘ and the scroll wheel, and leaves a plain scroll alone", () => {
    const { stage } = open();
    const viewer = screen.getByRole("dialog");
    const plain = new WheelEvent("wheel", { deltaY: -200, cancelable: true, bubbles: true });
    viewer.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(stage().classList).toContain("fit");
    const pinch = new WheelEvent("wheel", { deltaY: -200, ctrlKey: true, cancelable: true, bubbles: true });
    act(() => {
      viewer.dispatchEvent(pinch);
    });
    expect(pinch.defaultPrevented).toBe(true);
    expect(stage().classList).toContain("actual");
    const level = screen.getByRole("button", { name: "Fit to screen" }).textContent;
    expect(level).toBe(`${Math.round(Math.min(976 / 4000, 688 / 3000) * Math.exp(0.5) * 100)}%`);
    // Back out past the fitted size: fitted again.
    act(() => {
      viewer.dispatchEvent(new WheelEvent("wheel", { deltaY: 2000, metaKey: true, cancelable: true, bubbles: true }));
    });
    expect(stage().classList).toContain("fit");
  });

  it("fits again when a bigger window catches up with the zoom", () => {
    const { stage } = open();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(stage().classList).toContain("actual");
    const size = { w: window.innerWidth, h: window.innerHeight };
    try {
      // Fits at 50% now: the 34% zoom is below that.
      Object.assign(window, { innerWidth: 2048, innerHeight: 1580 });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(stage().classList).toContain("fit");
      expect(screen.getByRole("button", { name: "Actual size" }).textContent).toBe("50%");
    } finally {
      Object.assign(window, { innerWidth: size.w, innerHeight: size.h });
    }
  });

  it("leaves a touchscreen pinch (Safari's gesture events) to the browser, but zooms on a trackpad's", () => {
    const pinch = () => {
      const e = Object.assign(new Event("gesturestart", { cancelable: true, bubbles: true }), { scale: 1, clientX: 0, clientY: 0 });
      screen.getByRole("dialog").dispatchEvent(e);
      return e.defaultPrevented;
    };
    const before = window.matchMedia;
    try {
      window.matchMedia = ((q: string) => ({ matches: q === "(pointer: coarse)" })) as unknown as typeof window.matchMedia;
      open();
      expect(pinch()).toBe(false);
      cleanup();
      window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia;
      open();
      expect(pinch()).toBe(true);
    } finally {
      window.matchMedia = before;
    }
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

describe("swiping the image away (#150)", () => {
  const touch = { pointerType: "touch", button: 0 };

  it("follows your finger, and past the threshold slides off and closes", () => {
    vi.useFakeTimers();
    try {
      const { img, stage, onClose } = open();
      const s = stage() as HTMLDivElement;
      fireEvent.pointerDown(img, { ...touch, clientX: 200, clientY: 300 });
      fireEvent.pointerMove(s, { ...touch, clientX: 205, clientY: 360 });
      expect(s.style.transform).toBe("translateY(60px)");
      fireEvent.pointerMove(s, { ...touch, clientX: 205, clientY: 500 });
      fireEvent.pointerUp(s, { ...touch, clientX: 205, clientY: 500 });
      expect(s.style.transform).toBe(`translateY(${window.innerHeight}px)`);
      expect(onClose).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(200));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("springs back from a short, slow drag, and that's no click; a quick flick closes", () => {
    vi.useFakeTimers();
    try {
      const { img, stage, onClose } = open();
      const s = stage() as HTMLDivElement;
      fireEvent.pointerDown(img, { ...touch, clientX: 200, clientY: 300 });
      fireEvent.pointerMove(s, { ...touch, clientX: 200, clientY: 260 });
      expect(s.style.transform).toBe("translateY(-40px)");
      act(() => vi.advanceTimersByTime(1000));
      fireEvent.pointerUp(s, { ...touch, clientX: 200, clientY: 260 });
      expect(s.style.transform).toBe("");
      fireEvent.click(screen.getByRole("dialog"));
      expect(onClose).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(10));
      // The same distance, quickly: closes.
      fireEvent.pointerDown(img, { ...touch, clientX: 200, clientY: 300 });
      act(() => vi.advanceTimersByTime(30));
      fireEvent.pointerMove(s, { ...touch, clientX: 200, clientY: 260 });
      fireEvent.pointerUp(s, { ...touch, clientX: 200, clientY: 260 });
      act(() => vi.advanceTimersByTime(200));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a mouse drag, and a full-size image, alone", () => {
    const { img, stage } = open();
    const s = stage() as HTMLDivElement;
    fireEvent.pointerDown(img, { pointerType: "mouse", button: 0, clientX: 200, clientY: 300 });
    fireEvent.pointerMove(s, { pointerType: "mouse", clientX: 200, clientY: 500 });
    expect(s.style.transform).toBe("");
    fireEvent.pointerUp(s);
    fireEvent.click(screen.getByRole("button", { name: "Actual size" }));
    fireEvent.pointerDown(s, { ...touch, clientX: 200, clientY: 300 });
    fireEvent.pointerMove(s, { ...touch, clientX: 200, clientY: 500 });
    expect(s.style.transform).toBe("");
  });

  it("is one finger's: another finger landing doesn't take it over or close the viewer", () => {
    vi.useFakeTimers();
    try {
      const { img, stage, onClose } = open();
      const s = stage() as HTMLDivElement;
      fireEvent.pointerDown(img, { ...touch, pointerId: 1, clientX: 200, clientY: 200 });
      fireEvent.pointerDown(img, { ...touch, pointerId: 2, clientX: 200, clientY: 500 });
      fireEvent.pointerMove(s, { ...touch, pointerId: 1, clientX: 200, clientY: 210 });
      fireEvent.pointerUp(s, { ...touch, pointerId: 1, clientX: 200, clientY: 210 });
      fireEvent.pointerUp(s, { ...touch, pointerId: 2, clientX: 200, clientY: 520 });
      // The click the browser sends after the gesture closes nothing; nor does a swipe.
      fireEvent.click(screen.getByRole("dialog"));
      act(() => vi.advanceTimersByTime(500));
      expect(onClose).not.toHaveBeenCalled();
      expect(s.style.transform).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts the image back when a pinch starts mid-swipe, and the pinch closes nothing", () => {
    vi.useFakeTimers();
    try {
      const { img, stage, onClose } = open();
      const s = stage() as HTMLDivElement;
      fireEvent.pointerDown(img, { ...touch, pointerId: 1, clientX: 200, clientY: 200 });
      fireEvent.pointerMove(s, { ...touch, pointerId: 1, clientX: 200, clientY: 300 });
      expect(s.style.transform).toBe("translateY(100px)");
      // On the backdrop the swipe uncovered.
      fireEvent.pointerDown(screen.getByRole("dialog"), { ...touch, pointerId: 2, clientX: 250, clientY: 40 });
      expect(s.style.transform).toBe("");
      expect((screen.getByRole("dialog") as HTMLElement).style.getPropertyValue("--swipe-fade")).toBe("");
      fireEvent.pointerMove(s, { ...touch, pointerId: 1, clientX: 200, clientY: 600 });
      expect(s.style.transform).toBe("");
      fireEvent.pointerCancel(s, { ...touch, pointerId: 2 });
      fireEvent.pointerUp(s, { ...touch, pointerId: 1, clientX: 200, clientY: 600 });
      act(() => vi.advanceTimersByTime(500));
      expect(onClose).not.toHaveBeenCalled();
      expect(s.style.transform).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("zoomStep", () => {
  it("steps by half again, stopping at actual size and twice it, and back to fitted", () => {
    expect(zoomStep(null, 0.25, 1)).toBe(0.375);
    expect(zoomStep(0.8, 0.25, 1)).toBe(1);
    expect(zoomStep(1, 0.25, 1)).toBe(1.5);
    expect(zoomStep(1.5, 0.25, 1)).toBe(MAX_ZOOM);
    expect(zoomStep(MAX_ZOOM, 0.25, -1)).toBeCloseTo(4 / 3);
    expect(zoomStep(4 / 3, 0.25, -1)).toBe(1);
    expect(zoomStep(0.375, 0.25, -1)).toBeNull();
    expect(zoomStep(0.3, 0.25, -1)).toBeNull();
  });

  it("keeps actual size a stop for an image barely bigger than the screen", () => {
    const fit = 1200 / 1201;
    expect(zoomStep(null, fit, 1)).toBe(1);
    expect(zoomStep(1, fit, 1)).toBe(1.5);
    expect(zoomStep(1.5, fit, -1)).toBe(1);
    expect(zoomStep(1, fit, -1)).toBeNull();
  });
});
