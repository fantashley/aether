import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SyncState } from "matrix-js-sdk";
import { ConnectionNotice, LOST_AFTER_MS } from "./ConnectionNotice";

const OFFLINE = "You're offline. Messages will catch up once you're back.";
const LOST = "Connection lost. Reconnecting…";

let online = true;
beforeEach(() => {
  vi.useFakeTimers();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const text = () => screen.queryByRole("status")?.textContent ?? null;
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const go = (on: boolean) =>
  act(() => {
    online = on;
    window.dispatchEvent(new Event(on ? "online" : "offline"));
  });

describe("reconnecting (#154, #223)", () => {
  it.each([SyncState.Reconnecting, SyncState.Error])("says nothing (%s) until it's gone on a while", (state) => {
    render(<ConnectionNotice sync={state} />);
    pass(LOST_AFTER_MS - 1);
    expect(text()).toBeNull();
    pass(1);
    expect(text()).toBe(LOST);
  });

  it("counts on from reconnecting to failing, as one lost connection", () => {
    const { rerender } = render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    pass(LOST_AFTER_MS - 1_000);
    rerender(<ConnectionNotice sync={SyncState.Error} />);
    pass(1_000);
    expect(text()).toBe(LOST);
  });

  it("a short reconnect, as after opening the app, says nothing, and the next starts afresh", () => {
    const { rerender } = render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    pass(8_000);
    rerender(<ConnectionNotice sync={SyncState.Syncing} />);
    pass(LOST_AFTER_MS);
    expect(text()).toBeNull();
    rerender(<ConnectionNotice sync={SyncState.Reconnecting} />);
    pass(8_000);
    expect(text()).toBeNull();
  });

  it("then says whether the device is offline, as that changes", () => {
    online = false;
    render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    expect(text()).toBeNull();
    pass(LOST_AFTER_MS);
    expect(text()).toBe(OFFLINE);
    go(true);
    expect(text()).toBe(LOST);
    go(false);
    expect(text()).toBe(OFFLINE);
  });

  it("being offline while synced says nothing", () => {
    online = false;
    render(<ConnectionNotice sync={SyncState.Syncing} />);
    pass(LOST_AFTER_MS);
    expect(text()).toBeNull();
  });

  it("says so if the app opened on saved rooms and hasn't caught up for a while", () => {
    const { rerender } = render(<ConnectionNotice sync={SyncState.Prepared} live={false} />);
    pass(LOST_AFTER_MS - 1);
    expect(text()).toBeNull();
    pass(1);
    expect(text()).toBe(LOST);
    rerender(<ConnectionNotice sync={SyncState.Syncing} live />);
    expect(text()).toBeNull();
  });
});
