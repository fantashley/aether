import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { NewChat } from "./NewChat";

afterEach(cleanup);

function setup(opts: { space?: boolean; mayAdd?: boolean; addFails?: number; mode?: "room" | "space"; slow?: boolean } = {}) {
  let finish!: () => void;
  let fails = opts.addFails ?? 0;
  const client = {
    getUserId: () => "@me:hs",
    getDomain: () => "hs",
    getRoom: () => null,
    getCrypto: () => ({}),
    createRoom: vi.fn(async () => {
      if (opts.slow) await new Promise<void>((r) => (finish = r));
      return { room_id: "!new" };
    }),
    sendStateEvent: vi.fn(async () => {
      if (fails-- > 0) throw new Error("no");
      return {};
    }),
  } as unknown as MatrixClient;
  const may = { add: opts.mayAdd ?? true };
  const makeSpace = (roomId: string, name: string) =>
    ({ roomId, name, currentState: { maySendStateEvent: () => may.add } }) as unknown as Room;
  const space = opts.space ? makeSpace("!space", "Work") : null;
  const onDone = vi.fn();
  const onSpace = vi.fn();
  const show = (sp: Room | null) => (
    <ClientContext.Provider value={client}>
      <NewChat initialMode={opts.mode ?? "room"} space={sp} onDone={onDone} onSpace={onSpace} onClose={() => {}} />
    </ClientContext.Provider>
  );
  const { rerender } = render(show(space));
  const choose = (roomId: string, name: string) => rerender(show(makeSpace(roomId, name)));
  return { client, onDone, onSpace, may, choose, finish: () => finish() };
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const create = () => act(async () => fireEvent.click(screen.getByRole("button", { name: /^(Create|Try again)$/ })));

describe("creating a space", () => {
  it("makes a space only admins post in, then chooses it", async () => {
    const { client, onSpace, onDone } = setup({ mode: "space" });
    type("Name", " Friends ");
    type("Topic (optional)", "Hangouts");
    await create();
    expect(client.createRoom).toHaveBeenCalledWith({
      name: "Friends",
      topic: "Hangouts",
      preset: "private_chat",
      creation_content: { type: "m.space" },
      power_level_content_override: { events_default: 100, invite: 50 },
    });
    expect(onSpace).toHaveBeenCalledWith("!new");
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("a new room in the chosen space", () => {
  it("is added to the space, through your server, unless you say not", async () => {
    const { client, onDone } = setup({ space: true });
    type("Name", "Standup");
    await create();
    expect(client.sendStateEvent).toHaveBeenCalledWith("!space", "m.space.child", { via: ["hs"] }, "!new");
    expect(onDone).toHaveBeenCalledWith("!new");
  });

  it("isn't, with the box unticked", async () => {
    const { client, onDone } = setup({ space: true });
    type("Name", "Standup");
    fireEvent.click(screen.getByLabelText(/Add it to Work/));
    await create();
    expect(client.sendStateEvent).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledWith("!new");
  });

  it("isn't offered where you may not add rooms", () => {
    setup({ space: true, mayAdd: false });
    expect(screen.queryByLabelText(/Add it to/)).toBeNull();
  });

  it("when adding fails, says so and retries only the adding", async () => {
    const { client, onDone } = setup({ space: true, addFails: 1 });
    type("Name", "Standup");
    await create();
    expect(screen.getByRole("alert").textContent).toContain("The room was made, but couldn't be added to Work.");
    expect(onDone).not.toHaveBeenCalled();
    await create();
    expect(client.createRoom).toHaveBeenCalledTimes(1);
    expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledWith("!new");
  });

  it("retries in the space it was made for, even with another chosen since", async () => {
    const { client, onDone, choose } = setup({ space: true, addFails: 1 });
    type("Name", "Standup");
    await create();
    choose("!other", "Other");
    expect(screen.getByLabelText(/Add it to/).parentElement!.textContent).toContain("Add it to Work");
    await create();
    expect(client.sendStateEvent).toHaveBeenLastCalledWith("!space", "m.space.child", { via: ["hs"] }, "!new");
    expect(onDone).toHaveBeenCalledWith("!new");
  });

  it("where you may no longer add to that space, says so and only opens the room", async () => {
    const { client, onDone, may } = setup({ space: true, addFails: 1 });
    type("Name", "Standup");
    await create();
    may.add = false;
    await create();
    expect(screen.getByRole("alert").textContent).toBe("You can't add rooms to Work any more. The room is under Home.");
    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open it" })));
    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith("!new");
  });

  it("keeps what it's making from still while it works, and Try again works whatever was typed", async () => {
    const { finish, onDone } = setup({ space: true, addFails: 1, slow: true });
    type("Name", "Standup");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/Add it to Work/) as HTMLInputElement).disabled).toBe(true);
    await act(async () => finish());
    expect((screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(false);
    await create();
    expect(onDone).toHaveBeenCalledWith("!new");
  });
});
