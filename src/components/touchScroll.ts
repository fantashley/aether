/** How long without a scroll event before a finger's scroll has come to rest. */
export const REST_MS = 150;

/**
 * Follows scrolling by touch in `el`: dragging, and coasting once let go.
 * What's added above the view in the meantime makes it jump by its height,
 * as the browser goes on from where the scroll was, counted from the top.
 */
export function followTouch(el: HTMLElement): { atRest(): Promise<void>; stop(): void } {
  // The touches that began in it (one elsewhere on the screen doesn't count).
  const fingers = new Set<number>();
  let coasting = false;
  let last = -Infinity;
  const resting = () => performance.now() - last >= REST_MS;
  const moving = () => fingers.size > 0 || (coasting && !resting());
  const onEnd = (e: Event) => {
    for (const t of (e as TouchEvent).changedTouches) fingers.delete(t.identifier);
    coasting = true;
    last = performance.now();
  };
  const onStart = (e: TouchEvent) => {
    for (const t of e.changedTouches) {
      fingers.add(t.identifier);
      // It ends on what it began on, even if that's gone from the page by then. (Added once, however often it's asked.)
      t.target.addEventListener("touchend", onEnd);
      t.target.addEventListener("touchcancel", onEnd);
    }
  };
  const onScroll = () => {
    // Come to rest before this: some other scroll.
    if (resting()) coasting = false;
    last = performance.now();
  };
  const onWheel = () => {
    coasting = false;
  };
  el.addEventListener("touchstart", onStart, { passive: true });
  el.addEventListener("scroll", onScroll, { passive: true });
  el.addEventListener("wheel", onWheel, { passive: true });
  let stopped = false;
  return {
    /**
     * Resolves once no finger is on it and it has stopped: at once if it's
     * not being scrolled by touch. What's done right after an `await` of it,
     * without waiting for anything else, comes before any new touch.
     */
    async atRest() {
      while (!stopped && moving()) await new Promise((r) => setTimeout(r, 30));
    },
    stop() {
      stopped = true;
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
    },
  };
}
