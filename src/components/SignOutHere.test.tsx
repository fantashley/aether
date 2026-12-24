import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import type { KeysAtRisk } from "../matrix/keysAtRisk";

const h = vi.hoisted(() => ({ risk: vi.fn(), check: vi.fn() }));
vi.mock("../matrix/keysAtRisk", () => ({ keysAtRisk: h.risk }));
vi.mock("../matrix/verification", () => ({ checkRecoveryKey: h.check }));
const { SignOutHere } = await import("./SignOutHere");

const backedUp: KeysAtRisk = { kind: "backed-up", version: "7", recovery: "r", device: false };
const client = {} as MatrixClient;
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

async function ask(risk: KeysAtRisk) {
  h.risk.mockResolvedValue(risk);
  const onCancel = vi.fn();
  const onSignOut = vi.fn();
  render(<SignOutHere client={client} returnFocus={null} onCancel={onCancel} onSignOut={onSignOut} />);
  await flush();
  return { onCancel, onSignOut };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("SignOutHere", () => {
  it("doesn't let you sign out until it has looked, and Escape cancels", async () => {
    h.risk.mockReturnValue(new Promise(() => {}));
    const onCancel = vi.fn();
    render(<SignOutHere client={client} returnFocus={null} onCancel={onCancel} onSignOut={() => {}} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Sign out" }).disabled).toBe(true);
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("warns when messages would be lost", async () => {
    const { onSignOut } = await ask({ kind: "not-backed-up" });
    expect(screen.getByRole("status").textContent).toMatch(/will be lost/);
    expect(onSignOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("looks again before signing out, and asks again if keys came meanwhile", async () => {
    const { onSignOut } = await ask({ kind: "nothing" });
    h.risk.mockResolvedValue({ kind: "not-backed-up" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("doesn't sign out when cancelled during that last look", async () => {
    const { onSignOut } = await ask({ kind: "nothing" });
    let answer!: (r: KeysAtRisk) => void;
    h.risk.mockReturnValue(new Promise((r) => (answer = r)));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    cleanup();
    answer({ kind: "nothing" });
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
  });

  it("follows a backup until it's finished", async () => {
    await ask({ kind: "unfinished", left: 12 });
    expect(screen.getByRole("status").textContent).toMatch(/12 to go/);
    h.risk.mockResolvedValue(backedUp);
    await act(async () => void (await vi.advanceTimersByTimeAsync(3_000)));
    expect(screen.getByText(/has backed up/)).toBeTruthy();
    expect(screen.queryByText(/to go/)).toBeNull();
  });

  it("checks a recovery key, saying what's wrong with a bad one", async () => {
    const { onSignOut } = await ask(backedUp);
    // Not promised yet: the key you have may be another.
    expect(screen.getByRole("button", { name: "Sign out anyway" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check my recovery key" }));
    const field = screen.getByLabelText<HTMLInputElement>("Recovery key or phrase");
    h.check.mockRejectedValueOnce(new Error("That isn't a recovery key."));
    fireEvent.change(field, { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("That isn't a recovery key.");
    expect(screen.getByRole("button", { name: "Sign out anyway" })).toBeTruthy();
    h.check.mockResolvedValueOnce({ version: "7", recovery: "r" });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await flush();
    expect(h.check).toHaveBeenLastCalledWith(client, "nope");
    expect(screen.getByText(/Your recovery key opens your message backup/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check my recovery key" })).toBeNull();

    // The recovery key was replaced meanwhile: the one checked doesn't count for it.
    h.risk.mockResolvedValue({ ...backedUp, recovery: "r2" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
    await flush();
    expect(onSignOut).not.toHaveBeenCalled();
    expect(screen.getByText(/check it before you sign out/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check my recovery key" })).toBeTruthy();
  });

  it("doesn't count a key checked against a backup since replaced", async () => {
    await ask(backedUp);
    fireEvent.click(screen.getByRole("button", { name: "Check my recovery key" }));
    fireEvent.change(screen.getByLabelText("Recovery key or phrase"), { target: { value: "k" } });
    h.check.mockResolvedValueOnce({ version: "6", recovery: "r" });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await flush();
    expect(screen.getByRole("button", { name: "Sign out anyway" })).toBeTruthy();
  });
});
