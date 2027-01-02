import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { Session } from "./matrix/session";
import { installNamedLocks } from "./test/locks";

// React's development mode mounts, unmounts and mounts again: the real
// claimDevice must not leave the second mount locked out by the first.

const started = vi.hoisted(() => ({ count: 0 }));
vi.mock("./matrix/session", async () => {
  class StartStopped extends Error {}
  class EncryptionNotStarted extends Error {}
  return {
    StartStopped,
    EncryptionNotStarted,
    loadSession: () => JSON.parse(localStorage.getItem("aether.session") ?? "null"),
    startClient: vi.fn(() => {
      started.count++;
      return new Promise(() => {});
    }),
    stopClient: vi.fn(),
    signOut: vi.fn(async () => {}),
    endSessionLocally: vi.fn(async () => {}),
  };
});
vi.mock("./components/Shell", () => ({ Shell: () => <p>shell</p> }));
vi.mock("./components/Login", () => ({ Login: () => <p>login screen</p> }));

const { App } = await import("./App");
const session: Session = { id: "s1", baseUrl: "https://hs.example.org", userId: "@me:example.org", accessToken: "t", deviceId: "D" };

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("aether.session", JSON.stringify(session));
  installNamedLocks();
});
afterEach(() => cleanup());

it("owns the device in a single tab under StrictMode", async () => {
  render(
    <StrictMode>
      <App finishingSignIn={null} />
    </StrictMode>,
  );
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(screen.queryByText(/open in another tab/)).toBeNull();
  expect(started.count).toBe(1);
});
