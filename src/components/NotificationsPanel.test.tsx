import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NotificationOffer, NotificationsPanel } from "./NotificationsPanel";
import { AppearancePanel } from "./AppearancePanel";
import { AppearanceProvider } from "../theme/appearance";

afterEach(cleanup);

describe("notification settings", () => {
  it("have their own drawer, which Escape closes", () => {
    const onClose = vi.fn();
    render(<NotificationsPanel onClose={onClose} />);
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Notifications" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("aren't in Appearance any more", () => {
    render(
      <AppearanceProvider>
        <AppearancePanel onClose={() => {}} />
      </AppearanceProvider>,
    );
    expect(screen.getByRole("dialog", { name: "Appearance" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Notifications" })).toBeNull();
  });
});

describe("the offer to turn notifications on", () => {
  const request = vi.fn(async () => "granted");
  const browser = (permission: string) => vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission, requestPermission: request }));
  const offer = () => screen.queryByRole("status");
  beforeEach(() => {
    localStorage.clear();
    request.mockClear();
    browser("default");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks the browser only once it's taken up, and then goes", async () => {
    render(<NotificationOffer />);
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(offer()).toBeNull());
    expect(request).toHaveBeenCalledOnce();
    expect(localStorage.getItem("aether.notifications")).toBe("on");
  });

  it("isn't made again once it's turned down", () => {
    const { unmount } = render(<NotificationOffer />);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(offer()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    unmount();
    render(<NotificationOffer />);
    expect(offer()).toBeNull();
  });

  it("isn't made where the browser already refuses them, or can't show any", () => {
    browser("denied");
    const { unmount } = render(<NotificationOffer />);
    expect(offer()).toBeNull();
    unmount();
    vi.stubGlobal("Notification", undefined);
    render(<NotificationOffer />);
    expect(offer()).toBeNull();
  });
});
