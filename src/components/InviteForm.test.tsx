import { EventEmitter } from "events";
import { cleanup, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { afterEach, expect, it } from "vitest";
import { ClientContext } from "../matrix/hooks";
import { InviteForm } from "./MembersPanel";

afterEach(cleanup);

it("says that people you invite can read earlier encrypted messages, where they can", () => {
  const noted = (encrypted: boolean, history_visibility?: string) => {
    const room = {
      roomId: "!r",
      hasEncryptionStateEvent: () => encrypted,
      currentState: { getStateEvents: (t: string) => (t === "m.room.history_visibility" && history_visibility ? { getContent: () => ({ history_visibility }) } : null) },
    } as unknown as Room;
    render(
      <ClientContext.Provider value={new EventEmitter() as unknown as MatrixClient}>
        <InviteForm room={room} />
      </ClientContext.Provider>,
    );
    const found = !!screen.queryByText(/can read earlier messages/);
    cleanup();
    return found;
  };
  for (const history of [undefined, "shared", "world_readable"]) expect(noted(true, history)).toBe(true);
  for (const history of ["invited", "joined"]) expect(noted(true, history)).toBe(false);
  expect(noted(false)).toBe(false);
});
