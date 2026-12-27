import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import { useState, type ReactNode } from "react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

// Android's Back (goBack in native.ts), through the real things it closes.

const native = vi.hoisted(() => ({ save: null as null | { done(saved: boolean): void; fail(why: string): void } }));
vi.mock("../native", async (actual) => ({
  ...(await actual<typeof import("../native")>()),
  isNative: true,
  saveFile: () => new Promise((done, fail) => (native.save = { done, fail: (why) => fail(why) })),
}));
vi.mock("../matrix/setup", () => ({ setUpEncryption: vi.fn(async () => "on"), setupStatus: vi.fn() }));
vi.mock("../matrix/media", async (actual) => ({
  ...(await actual<typeof import("../matrix/media")>()),
  useMxcMedia: () => ({ status: "ready", url: "blob:full", broken: () => {} }),
}));
vi.mock("../matrix/forward", () => ({ forwardTargets: () => [], forwardTo: vi.fn() }));
vi.mock("../matrix/roomName", () => ({ roomDisplayName: () => "Room", useRoomNames: () => 0 }));
vi.mock("./Composer", () => ({ Composer: () => null }));
// A message that has something of its own open, over the thread it's in.
const over = vi.hoisted(() => ({ show: (_close: () => void): ReactNode => null }));
vi.mock("./Message", async (actual) => ({
  ...(await actual<typeof import("./Message")>()),
  Message: function Message() {
    const [open, setOpen] = useState(true);
    return open ? over.show(() => setOpen(false)) : null;
  },
}));

const { goBack } = await import("../native");
const { Lightbox } = await import("./Message");
const { ForwardDialog } = await import("./ForwardDialog");
const { ThreadPanel } = await import("./ThreadPanel");
const { NewChat } = await import("./NewChat");
const { SetupDialog } = await import("./Setup");

beforeEach(() => void (native.save = null));
afterEach(cleanup);
const back = () => act(async () => void expect(goBack()).toBe(true));

function thread(inert = false) {
  const root = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: "@a:hs", event_id: "$root", room_id: "!r" });
  const room = Object.assign(new EventEmitter(), {
    roomId: "!r",
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    getThread: () => null,
    findEventById: () => root,
    getThreadUnreadNotificationCount: () => 0,
  }) as unknown as Room;
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => [] }) as unknown as MatrixClient;
  const onClose = vi.fn();
  const hideCall = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <div inert={inert}>
        <ThreadPanel room={room} threadId="$root" onClose={onClose} />
      </div>
      {inert && (
        <section className="call-window" data-shown="true">
          <header className="call-head">
            <button onClick={hideCall}>Hide</button>
          </header>
        </section>
      )}
    </ClientContext.Provider>,
  );
  return { onClose, hideCall };
}

it.each([
  ["an image", "photo.jpg", (close: () => void) => <Lightbox mxc="mxc://hs/abc" alt="photo.jpg" onClose={close} />],
  ["the forward dialog", "Forward message", (close: () => void) => <ForwardDialog event={{} as MatrixEvent} onClose={close} />],
])("closes %s in a thread, then the thread", async (_, name, show) => {
  over.show = show;
  const { onClose } = thread();
  expect(screen.getByRole("dialog", { name })).toBeTruthy();
  await back();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  await back();
  expect(onClose).toHaveBeenCalledOnce();
});

it("leaves a call, not the thread hidden under it", async () => {
  over.show = () => null;
  const { onClose, hideCall } = thread(true);
  await back();
  expect(hideCall).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
});

it("cancels a new chat, unless it's being made", async () => {
  const onClose = vi.fn();
  const client = { getUserId: () => "@me:hs", getDomain: () => "hs", getRoom: () => null, getCrypto: () => ({}), createRoom: () => new Promise(() => {}) } as unknown as MatrixClient;
  render(
    <ClientContext.Provider value={client}>
      <NewChat initialMode="room" space={null} onDone={() => {}} onSpace={() => {}} onClose={onClose} />
    </ClientContext.Provider>,
  );
  await back();
  expect(onClose).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Plans" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  await back();
  expect(onClose).toHaveBeenCalledOnce();
});

it("holds encryption setup while the recovery key is being saved, and keeps the key if that fails", async () => {
  const onClose = vi.fn();
  const client = { getCrypto: () => ({ createRecoveryKeyFromPassphrase: async () => ({ encodedPrivateKey: "EsT1 key" }) }) } as unknown as MatrixClient;
  render(<SetupDialog client={client} status="fresh" onClose={onClose} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Make my recovery key" })));
  fireEvent.click(screen.getByRole("checkbox"));
  const go = () => screen.getByRole<HTMLButtonElement>("button", { name: "Set up encryption" });
  expect(go().disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Download" }));
  expect(go().disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Saving…" }).disabled).toBe(true);
  await act(async () => native.save!.fail("Couldn't save the file: disk full"));
  expect(screen.getByRole("alert").textContent).toContain("disk full");
  expect(screen.getByLabelText("Recovery key").textContent).toBe("EsT1 key");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download" }).disabled).toBe(false);
  expect(go().disabled).toBe(false);
  await back();
  expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
});
