import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("are a switch, which says at once how to change one room", async () => {
    localStorage.clear();
    vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "granted", requestPermission: vi.fn(async () => "granted") }));
    render(<NotificationsPanel onClose={() => {}} />);
    const toggle = screen.getByRole<HTMLInputElement>("switch", { name: /^Desktop notifications/ });
    expect(toggle.checked).toBe(false);
    expect(screen.queryByText(/mentions only/)).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(screen.getByText(/^Right-click a room.*mentions only/)).toBeTruthy();
    vi.unstubAllGlobals();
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

  it("asks once, and stays turned down if the browser's answer comes after Not now", async () => {
    let answer!: (p: string) => void;
    request.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    render(<NotificationOffer />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(request).toHaveBeenCalledOnce();
    await act(async () => answer("granted"));
    expect(localStorage.getItem("aether.notifications")).toBe("off");
    expect(offer()).toBeNull();
  });

  it.each([
    ["", "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36"],
    [", also when it says it's a computer's", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"],
  ])("isn't made in Chrome on Android, which can't show any from a page%s", async (_, ua) => {
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
    class Refusing {
      static permission = "default";
      constructor() {
        throw new TypeError("Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
    }
    vi.stubGlobal("Notification", Refusing);
    vi.resetModules();
    const fresh = await import("../matrix/notify");
    expect(fresh.notificationsUndecided()).toBe(false);
    agent.mockRestore();
    vi.resetModules();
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
