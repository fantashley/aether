import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Reactions } from "./Message";

afterEach(cleanup);

const reaction = (sender: string) => ({ getSender: () => sender, isRedacted: () => false }) as unknown as MatrixEvent;
const names: Record<string, string> = { "@me:hs": "Me", "@ana:hs": "Ana", "@bo:hs": "Bo" };
const room = {
  roomId: "!r",
  getMember: (id: string) => (names[id] ? { name: names[id], rawDisplayName: names[id] } : null),
  relations: {
    getChildEventsForEvent: () => ({
      getSortedAnnotationsByKey: () => [["🎉", new Set([reaction("@ana:hs"), reaction("@me:hs"), reaction("@bo:hs")])]],
    }),
  },
} as unknown as Room;
const client = { getUserId: () => "@me:hs" } as unknown as MatrixClient;

describe("Reactions", () => {
  it("names who reacted in the quick tooltip and for screen readers", () => {
    render(
      <ClientContext.Provider value={client}>
        <Reactions room={room} eventId="$e" onToggle={() => {}} />
      </ClientContext.Provider>,
    );
    const chip = screen.getByRole("button", { pressed: true });
    expect(chip.getAttribute("data-tip")).toBe("Ana, You, Bo reacted with 🎉");
    expect(chip.getAttribute("aria-label")).toBe("🎉, 3: Ana, You, Bo");
    expect(chip.hasAttribute("title")).toBe(false);
  });
});
