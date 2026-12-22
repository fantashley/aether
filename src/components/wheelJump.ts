/** How long after the wheel turns a scroll may still be its doing. */
export const WHEEL_MS = 250;
/** The most a wheel moves the view between two scroll events, give or take. */
const TICK_PX = 240;

/** How far a row is from the top of all that's in the scroller. */
export function above(el: HTMLElement, row: HTMLElement): number {
  // column-reverse: scrollTop is 0 at the bottom and negative going up.
  const scrolledFromTop = el.scrollHeight - el.clientHeight + el.scrollTop;
  return row.getBoundingClientRect().top - el.getBoundingClientRect().top + scrolledFromTop;
}

/** Whether a move is the wheel's own small one plus a jump up by what was just added above (`by`). */
export function isWheelJump(moved: number, by: number): boolean {
  return by > TICK_PX * 2 && Math.abs(moved + by) <= TICK_PX;
}
