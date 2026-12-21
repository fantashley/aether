// One touch, one gesture: when a press and hold takes a touch (opening a
// menu), other gestures following the same touch, such as swipe back, let go.

let claimed: number | null = null;

/** The press and hold has taken this touch. */
export function claimTouch(pointerId: number): void {
  claimed = pointerId;
}

/** Whether another gesture has taken this touch. */
export function touchClaimed(pointerId: number): boolean {
  return claimed === pointerId;
}

/** A new touch starts: nothing has taken it yet. */
export function newTouch(): void {
  claimed = null;
}
