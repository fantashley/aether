import { describe, expect, it } from "vitest";
import { isWheelJump } from "./wheelJump";

describe("a wheel scroll thrown up by older messages loading (#227)", () => {
  it("is told by the height they added, give or take the wheel's own move", () => {
    // Measured in Chromium: 2,443px added, the view thrown from -1200 to -3702.
    expect(isWheelJump(-2502, 2443)).toBe(true);
    expect(isWheelJump(-2443, 2443)).toBe(true);
  });
  it("isn't an ordinary scroll, up or down, or the start of a jump to the bottom", () => {
    for (const moved of [-120, 120, 0, -1200, 2443]) expect(isWheelJump(moved, 2443)).toBe(false);
  });
  it("isn't told apart from the wheel's own moves when little was added", () => {
    expect(isWheelJump(-300, 300)).toBe(false);
  });
});
