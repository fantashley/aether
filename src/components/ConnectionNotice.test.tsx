import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { SyncState } from "matrix-js-sdk";
import { ConnectionNotice, LOST_AFTER_MS, QUIET_AFTER_MS } from "./ConnectionNotice";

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

describe("reconnecting (#154)", () => {
  it("says nothing at first, then quietly Connecting…, and warns only after a while", () => {
    render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    expect(text()).toBeNull();
    act(() => vi.advanceTimersByTime(QUIET_AFTER_MS));
    expect(text()).toBe("Connecting…");
    expect(screen.getByRole("status").classList).toContain("banner-quiet");
    act(() => vi.advanceTimersByTime(LOST_AFTER_MS - QUIET_AFTER_MS));
    expect(text()).toBe("Connection lost. Reconnecting…");
    expect(screen.getByRole("status").classList).not.toContain("banner-quiet");
  });

  it("a short reconnect, as after opening the app, never warns, and the next starts afresh", () => {
    const { rerender } = render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    act(() => vi.advanceTimersByTime(8_000));
    rerender(<ConnectionNotice sync={SyncState.Syncing} />);
    expect(text()).toBeNull();
    act(() => vi.advanceTimersByTime(LOST_AFTER_MS));
    expect(text()).toBeNull();
    rerender(<ConnectionNotice sync={SyncState.Reconnecting} />);
    act(() => vi.advanceTimersByTime(8_000));
    expect(text()).toBe("Connecting…");
  });

  it("says so at once when the device is offline, or goes offline meanwhile", () => {
    online = false;
    const { rerender } = render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    expect(text()).toBe("You're offline. Messages will catch up once you're back.");
    rerender(<ConnectionNotice sync={SyncState.Syncing} />);
    online = true;
    rerender(<ConnectionNotice sync={SyncState.Reconnecting} />);
    expect(text()).toBeNull();
    online = false;
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(text()).toBe("You're offline. Messages will catch up once you're back.");
    // And the quiet note doesn't replace it.
    act(() => vi.advanceTimersByTime(QUIET_AFTER_MS));
    expect(text()).toBe("You're offline. Messages will catch up once you're back.");
  });
});

describe("online and offline while reconnecting (#154)", () => {
  const go = (on: boolean) =>
    act(() => {
      online = on;
      window.dispatchEvent(new Event(on ? "online" : "offline"));
    });

  it("going offline after the warning shows says so at once", () => {
    render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    act(() => vi.advanceTimersByTime(LOST_AFTER_MS));
    expect(text()).toBe("Connection lost. Reconnecting…");
    go(false);
    expect(text()).toBe("You're offline. Messages will catch up once you're back.");
  });

  it("coming back online, still reconnecting, goes back to how long it's been", () => {
    online = false;
    render(<ConnectionNotice sync={SyncState.Reconnecting} />);
    expect(text()).toBe("You're offline. Messages will catch up once you're back.");
    act(() => vi.advanceTimersByTime(5_000));
    go(true);
    expect(text()).toBe("Connecting…");
    act(() => vi.advanceTimersByTime(LOST_AFTER_MS));
    expect(text()).toBe("Connection lost. Reconnecting…");
  });

  it("being offline while synced says nothing", () => {
    online = false;
    render(<ConnectionNotice sync={SyncState.Syncing} />);
    go(false);
    expect(text()).toBeNull();
  });
});

