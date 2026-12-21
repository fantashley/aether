import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NotificationsPanel } from "./NotificationsPanel";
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
