import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EventEmitter } from "events";
import { RoomStateEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { RoomSettingsPanel } from "./RoomSettingsPanel";

afterEach(cleanup);

function setup(opts: { crypto?: boolean; encrypted?: boolean } = {}) {
  const state: Record<string, Record<string, unknown>> = { "m.room.name": { name: "Old" }, "m.room.topic": { topic: "Old topic" } };
  const room = {
    roomId: "!r",
    name: "Old",
    hasEncryptionStateEvent: () => opts.encrypted ?? false,
    getJoinRule: () => "invite",
    getMxcAvatarUrl: () => null,
    getAvatarFallbackMember: () => null,
    currentState: {
      getStateEvents: (type: string) => (state[type] ? { getContent: () => state[type] } : null),
      mayClientSendStateEvent: () => true,
    },
  } as unknown as Room;
  const client = Object.assign(new EventEmitter(), {
    getCrypto: () => (opts.crypto === false ? undefined : {}),
    sendStateEvent: vi.fn(async () => ({ event_id: "$s" })),
    mxcUrlToHttp: () => null,
  }) as unknown as MatrixClient;
  render(
    <ClientContext.Provider value={client}>
      <RoomSettingsPanel room={room} onClose={() => {}} />
    </ClientContext.Provider>,
  );
  const changeState = (type: string, content: Record<string, unknown>) => {
    state[type] = content;
    act(() => {
      client.emit(RoomStateEvent.Events, {} as never, { roomId: "!r" } as never, null);
    });
  };
  return { client, changeState };
}

describe("room settings drawer", () => {
  it("saves only what you edited, showing others' changes to the rest", async () => {
    const { client, changeState } = setup();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mine" } });
    changeState("m.room.topic", { topic: "Theirs" });
    expect((screen.getByLabelText("Topic") as HTMLTextAreaElement).value).toBe("Theirs");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText("Saved.")).toBeTruthy());
    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
    expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.name", { name: "Mine" }, "");
  });

  it("forgets an edit you've undone, so others' later changes aren't reverted", () => {
    const { changeState } = setup();
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Mine" } });
    fireEvent.change(name, { target: { value: "Old" } });
    changeState("m.room.name", { name: "Theirs" });
    expect((name as HTMLInputElement).value).toBe("Theirs");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("isn't saveable just because the room changed", () => {
    const { changeState } = setup();
    changeState("m.room.name", { name: "Renamed elsewhere" });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("warns, before encryption goes on, that this device couldn't send", () => {
    setup({ crypto: false });
    expect(screen.getByText(/won't be able to send messages here from this device/)).toBeTruthy();
    expect(screen.queryByText(/can't read what was sent before/)).toBeNull();
  });
});
