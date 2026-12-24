import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EventEmitter } from "events";
import { RoomStateEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { RoomSettingsPanel } from "./RoomSettingsPanel";

afterEach(cleanup);

function setup(opts: { crypto?: boolean; encrypted?: boolean; leave?: () => Promise<unknown>; space?: boolean } = {}) {
  const state: Record<string, Record<string, unknown>> = { "m.room.name": { name: "Old" }, "m.room.topic": { topic: "Old topic" } };
  const room = {
    roomId: "!r",
    name: "Old",
    hasEncryptionStateEvent: () => opts.encrypted ?? false,
    getJoinRule: () => "invite",
    getMyMembership: () => "join",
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
    getAccountData: () => undefined,
    leave: vi.fn(opts.leave ?? (async () => ({}))),
    getCanonicalAlias: () => null,
  }) as unknown as MatrixClient;
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <RoomSettingsPanel room={room} onClose={onClose} returnFocus={null} space={opts.space} />
    </ClientContext.Provider>,
  );
  const changeState = (type: string, content: Record<string, unknown>) => {
    state[type] = content;
    act(() => {
      client.emit(RoomStateEvent.Events, { getType: () => type } as never, { roomId: "!r" } as never, null);
    });
  };
  return { client, changeState, onClose };
}

describe("room settings drawer", () => {
  it("gives the keyboard back to what opened it, unless something else has it", () => {
    const { client } = setup();
    cleanup();
    const opener = document.body.appendChild(document.createElement("button"));
    const other = document.body.appendChild(document.createElement("button"));
    const room = { roomId: "!r", name: "Old", hasEncryptionStateEvent: () => false, getMyMembership: () => "join", getMxcAvatarUrl: () => null, getAvatarFallbackMember: () => null, currentState: { getStateEvents: () => null, mayClientSendStateEvent: () => true } } as unknown as Room;
    const open = () =>
      render(
        <ClientContext.Provider value={client}>
          <RoomSettingsPanel room={room} onClose={() => {}} returnFocus={opener} space />
        </ClientContext.Provider>,
      );
    const first = open();
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Space settings" }));
    first.unmount();
    expect(document.activeElement).toBe(opener);
    const second = open();
    other.focus();
    second.unmount();
    expect(document.activeElement).toBe(other);
    opener.remove();
    other.remove();
  });

  it("shows who can read earlier messages, as they are, and lets you change it", async () => {
    const { client, changeState } = setup({ encrypted: true });
    const who = () => screen.getByLabelText("Who can read a message") as HTMLSelectElement;
    expect(who().value).toBe("shared");
    // Not to people outside an encrypted room.
    expect([...who().options].map((o) => o.value)).toEqual(["shared", "invited", "joined"]);
    fireEvent.change(who(), { target: { value: "joined" } });
    await waitFor(() => expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.history_visibility", { history_visibility: "joined" }, ""));
    changeState("m.room.history_visibility", { history_visibility: "invited" });
    await waitFor(() => expect(who().value).toBe("invited"));
    changeState("m.room.history_visibility", { history_visibility: "nonsense" });
    expect(who().value).toBe("shared");
  });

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

  it("leaves the room after asking; Escape closes only the question", async () => {
    const { client, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Leave room…" }));
    expect(screen.getByRole("dialog", { name: "Leave Old?" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Leave Old?" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(client.leave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Leave room…" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    // While leaving, the question stays up and can't be sent twice.
    expect((screen.getByRole("button", { name: "Leaving…" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(client.leave).toHaveBeenCalledTimes(1);
    expect(client.leave).toHaveBeenCalledWith("!r");
  });

  it("can't be dismissed while leaving, so a failure is never hidden", async () => {
    let fail!: (e: Error) => void;
    const { onClose } = setup({ leave: () => new Promise((_, reject) => (fail = reject)) });
    fireEvent.click(screen.getByRole("button", { name: "Leave room…" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Leave Old?" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => fail(new Error("offline")));
    expect(screen.getByRole("dialog", { name: "Leave Old?" }).contains(screen.getByRole("alert"))).toBe(true);
    // Once it's settled, it can be dismissed again.
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Leave Old?" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("says so, and stays open, when leaving fails", async () => {
    const { onClose } = setup({ leave: async () => { throw new Error("offline"); } });
    fireEvent.click(screen.getByRole("button", { name: "Leave room…" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't leave: offline"));
    expect(onClose).not.toHaveBeenCalled();
    // The question stays, with the reason in it, so you can try again.
    expect(screen.getByRole("dialog", { name: "Leave Old?" }).contains(screen.getByRole("alert"))).toBe(true);
    expect((screen.getByRole("button", { name: "Leave" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("a space's settings", () => {
  it("are its picture, name and topic, without encryption or leaving", () => {
    setup({ space: true });
    expect(screen.getByRole("dialog", { name: "Space settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close space settings" })).toBeTruthy();
    expect([...document.querySelectorAll("legend")].map((l) => l.textContent)).toEqual(["Picture"]);
    expect(screen.getByLabelText(/^Name/)).toBeTruthy();
    expect(screen.getByLabelText(/^Topic/)).toBeTruthy();
    expect(screen.queryByText(/encrypt/i)).toBeNull();
    expect(screen.queryByText(/Leave/)).toBeNull();
  });
});

