import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientContext } from "../matrix/hooks";
import { AppearanceProvider } from "../theme/appearance";
import { CallBar } from "./CallBar";

const hosted = vi.hoisted(() => ({ calls: [] as { opts: { room: { roomId: string }; onClosed(): void }; host: Record<"leave" | "stop" | "setScheme", ReturnType<typeof vi.fn>> }[], server: true as boolean | null, done: false }));
vi.mock("../matrix/callHost", () => ({
  callServerKnown: async () => hosted.server,
  mayCall: () => true,
  isDoneCalling: () => hosted.done,
  hostCall: (opts: never) => {
    const host = { leave: vi.fn(async () => {}), stop: vi.fn(), setScheme: vi.fn() };
    hosted.calls.push({ opts, host });
    return host;
  },
}));
const { CallStrip, CallWindow, CallsProvider, useCallWindow } = await import("./CallWindow");

beforeEach(() => {
  hosted.calls.length = 0;
  hosted.server = true;
});
afterEach(cleanup);

const session = Object.assign(new EventEmitter(), { memberships: [{ userId: "@ana:hs", isExpired: () => false }] });
const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => [], matrixRTC: { getRoomSession: () => session } }) as unknown as MatrixClient;
const makeRoom = (id: string) =>
  Object.assign(new EventEmitter(), { roomId: id, name: id, membersLoaded: () => true, getMember: () => null, getMyMembership: () => "join", getInvitedAndJoinedMemberCount: () => 3, currentState: { getStateEvents: () => null }, getLiveTimeline: () => ({ getState: () => undefined }) }) as unknown as Room;
const rooms = { A: makeRoom("A"), B: makeRoom("B") };

let go: (id: "A" | "B") => void;
function App() {
  const [viewing, setViewing] = useViewing();
  go = setViewing;
  const state = useCallWindow(viewing, (id) => setViewing(id as "A"));
  return (
    <CallsProvider calls={state.calls}>
      <CallStrip state={state} />
      <CallBar key={viewing} room={rooms[viewing]} />
      <CallWindow state={state} />
    </CallsProvider>
  );
}
import { useState } from "react";
const useViewing = () => useState<"A" | "B">("A");

const show = async () => {
  render(
    <AppearanceProvider>
      <ClientContext.Provider value={client}>
        <App />
      </ClientContext.Provider>
    </AppearanceProvider>,
  );
  await act(async () => {});
};
const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
const shown = () => document.querySelector(".call-window")?.getAttribute("data-shown") ?? null;

it("keeps the call going while you're elsewhere, with a way back and out", async () => {
  await show();
  await click("Join");
  expect(shown()).toBe("true");
  const frame = document.querySelector("iframe");
  await act(async () => go("B"));
  expect(shown()).toBe("false");
  expect(document.querySelector("iframe")).toBe(frame);
  // Coming back to the room doesn't cover it by itself.
  await act(async () => go("A"));
  expect(shown()).toBe("false");
  await act(async () => go("B"));
  await click("Return");
  expect(shown()).toBe("true");
  await click("Back to chat");
  await click("Leave");
  expect(shown()).toBeNull();
  expect(hosted.calls).toHaveLength(1);
  expect(hosted.calls[0].host.leave).toHaveBeenCalledOnce();
  expect(hosted.calls[0].host.stop).toHaveBeenCalledOnce();
});

it("hangs up one call before opening another", async () => {
  await show();
  await click("Join");
  await act(async () => go("B"));
  await click("Join");
  expect(hosted.calls.map((c) => c.opts.room.roomId)).toEqual(["A", "B"]);
  expect(hosted.calls[0].host.leave).toHaveBeenCalledOnce();
  expect(hosted.calls[0].host.stop).toHaveBeenCalledOnce();
  expect(shown()).toBe("true");
  act(() => hosted.calls[1].opts.onClosed());
  expect(shown()).toBeNull();
});

it("doesn't close the next call when the last is done being left", async () => {
  await show();
  await click("Join");
  await act(async () => go("B"));
  let done = () => {};
  const left = new Promise<void>((r) => (done = r));
  hosted.calls[0].host.leave.mockReturnValue(left);
  await click("Leave");
  await click("Join");
  await act(async () => done());
  expect(hosted.calls.map((c) => c.opts.room.roomId)).toEqual(["A", "B"]);
  expect(shown()).toBe("true");
  // Nor does a late word that the first one closed.
  act(() => hosted.calls[0].opts.onClosed());
  expect(shown()).toBe("true");
});

it("opens no other call once the account is being signed out", async () => {
  await show();
  await click("Join");
  await act(async () => go("B"));
  hosted.done = true;
  await click("Join");
  hosted.done = false;
  expect(hosted.calls).toHaveLength(1);
});

it("asks again when there was no telling, and says nothing meanwhile", async () => {
  vi.useFakeTimers();
  hosted.server = null;
  await show();
  expect(screen.getByRole("status").textContent).not.toContain("Join");
  hosted.server = true;
  await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));
  expect(screen.getByRole("button", { name: "Join" })).toBeTruthy();
  vi.useRealTimers();
});

it("says to join from Element where there's no call server", async () => {
  hosted.server = false;
  await show();
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("Join from Element");
});
