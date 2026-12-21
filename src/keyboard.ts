// The on-screen keyboard. When it opens, iOS keeps the page at its full
// height and scrolls it up to show the focused field above the keyboard,
// taking the room's header off the top of the screen. Instead, the app is
// sized to the part of the screen the keyboard leaves (the visual
// viewport), and iOS's scroll is undone, so the header stays at the top
// and the message box sits just above the keyboard.

/** How much of the screen the keyboard must cover to count as open (more than a toolbar). */
export const KEYBOARD_MIN = 120;

interface ViewportWindow {
  innerHeight: number;
  scrollY: number;
  scrollTo(x: number, y: number): void;
  visualViewport?: (EventTarget & { width: number; height: number; scale: number; offsetTop: number }) | null;
}

/** Keep the app inside the visible viewport while the keyboard is open. Returns a function that stops. */
export function fitToKeyboard(win: ViewportWindow = window, root: HTMLElement = document.documentElement): () => void {
  const vv = win.visualViewport;
  if (!vv) return () => {};
  // The screen's full height, at each width (turning the phone changes
  // both): the tallest the visible part has been, or the window, if taller.
  // Not the window alone: in a home-screen app iOS shrinks the window's
  // height with the keyboard as well, so the two would never differ.
  const tallest = new Map<number, number>();
  const apply = () => {
    const width = Math.round(vv.width);
    const full = Math.max(tallest.get(width) ?? 0, vv.height, win.innerHeight);
    if (vv.scale < 1.01) tallest.set(width, full);
    // Zooming in also shrinks the visual viewport: that isn't the keyboard.
    const open = vv.scale < 1.01 && full - vv.height > KEYBOARD_MIN;
    root.classList.toggle("keyboard-open", open);
    if (open) {
      // iOS may scroll the page, or pan the visible part down within it
      // (offsetTop) with the page unscrolled: undo either.
      if (win.scrollY !== 0 || vv.offsetTop !== 0) win.scrollTo(0, 0);
      // Where the visible part still starts lower down, the page reaches to
      // its bottom and the app is padded down to its top (base.css), so the
      // app fills exactly the visible part, with nothing cut off.
      const offset = Math.max(0, Math.round(vv.offsetTop));
      root.style.setProperty("--app-offset", `${offset}px`);
      root.style.setProperty("--app-height", `${offset + Math.round(vv.height)}px`);
    } else {
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-offset");
    }
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  apply();
  return () => {
    vv.removeEventListener("resize", apply);
    vv.removeEventListener("scroll", apply);
    root.classList.remove("keyboard-open");
    root.style.removeProperty("--app-height");
    root.style.removeProperty("--app-offset");
  };
}
