import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { AdminError, type AdminState } from "../matrix/adminAccess";
import { AdminPanel, LEAVING_MS, ServerAdmin } from "./ServerAdmin";

const fake = vi.hoisted(() => ({
  state: { kind: "none" } as unknown,
  listeners: new Set<() => void>(),
  reachable: vi.fn(async () => true),
  begin: vi.fn(async (_signal?: AbortSignal) => {}),
  end: vi.fn(),
}));
vi.mock("../matrix/adminAccess", async (actual) => ({
  ...(await actual<typeof import("../matrix/adminAccess")>()),
  adminReachable: fake.reachable,
  beginAdminAccess: fake.begin,
  endAdminAccess: fake.end,
  adminState: () => fake.state,
  onAdminState: (l: () => void) => (fake.listeners.add(l), () => fake.listeners.delete(l)),
}));

type Read = (page: string, query: Record<string, string> | undefined, signal: AbortSignal) => Promise<unknown>;
const users = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ name: `@u${from + i}:hs`, displayname: `User ${from + i}` }));
let read: ReturnType<typeof vi.fn<Read>>;

const become = (state: AdminState | { kind: "ready"; sessionId: string; access: unknown }) =>
  act(async () => {
    fake.state = state;
    for (const l of fake.listeners) l();
  });
const settle = () => act(async () => {});
const ui = (what = <AdminPanel />) => {
  const client = { mxcUrlToHttp: () => null } as unknown as MatrixClient;
  return render(
    <StrictMode>
      <ClientContext.Provider value={client}>{what}</ClientContext.Provider>
    </StrictMode>,
  );
}
const open = async () => {
  fake.state = { kind: "ready", sessionId: "s1", access: { read } };
  ui();
  await settle();
};
const rows = () => screen.getAllByRole("listitem").map((li) => li.textContent);

beforeEach(() => {
  fake.state = { kind: "none" };
  fake.reachable.mockReset().mockResolvedValue(true);
  fake.begin.mockReset().mockResolvedValue(undefined);
  fake.end.mockReset();
  read = vi.fn<Read>(async (page) => {
    if (page === "version") return { server_version: "1.167.1" };
    if (page === "users")
      return { total: 2, users: [{ name: "@ash:hs", displayname: "Ash", admin: true, creation_ts: 1_560_432_668_000 }, { name: "@gone:hs", displayname: null, deactivated: true, locked: true }] };
    return { total_rooms: 2, rooms: [{ room_id: "!a:hs", name: "Kitchen", canonical_alias: "#kitchen:hs", joined_members: 1, encryption: "m.megolm.v1.aes-sha2" }, { room_id: "!b:hs", name: null, joined_members: 3, encryption: null, public: true, room_type: "m.space" }] };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the way in", () => {
  it("shows only where the admin pages can be reached", async () => {
    fake.reachable.mockResolvedValue(false);
    const { container } = ui(<ServerAdmin />);
    await settle();
    expect(container.textContent).toBe("");
  });

  it("leaves for the sign-in page, and says so when it can't", async () => {
    fake.begin.mockRejectedValueOnce(new AdminError("Your homeserver's sign-in server has changed."));
    ui(<ServerAdmin />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Open server admin" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toMatch(/has changed/);
    fireEvent.click(screen.getByRole("button", { name: "Open server admin" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });
});

it("can be asked again when the page wasn't left after all", async () => {
  ui(<ServerAdmin />);
  await settle();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fireEvent.click(screen.getByRole("button", { name: "Open server admin" }));
  await settle();
  expect((screen.getByRole("button", { name: "Opening…" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => void vi.advanceTimersByTime(LEAVING_MS));
  fireEvent.click(screen.getByRole("button", { name: "Open server admin" }));
  expect(fake.begin).toHaveBeenCalledTimes(2);
});

it("doesn't leave for the sign-in page once closed", async () => {
  fake.begin.mockReturnValue(new Promise(() => {}));
  const { unmount } = ui(<ServerAdmin />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Open server admin" }));
  const signal = fake.begin.mock.lastCall![0]!;
  expect(signal.aborted).toBe(false);
  unmount();
  expect(signal.aborted).toBe(true);
});

describe("the admin panel", () => {
  it("isn't there without admin access, and goes when it ends", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Server admin" })).toBeTruthy();
    await become({ kind: "none" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.textContent).not.toMatch(/Ash|Kitchen/);
  });

  it("takes the lists away when access ends by itself, says why, and offers to ask again", async () => {
    await open();
    await become({ kind: "failed", sessionId: "s1", message: "Admin access only lasts a few minutes, and has ended." });
    expect(screen.getByRole("alert").textContent).toMatch(/only lasts/);
    expect(document.body.textContent).not.toMatch(/@ash:hs/);
    fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
    expect(fake.begin).toHaveBeenCalledOnce();
  });

  it("ends admin access when closed, each way", async () => {
    await open();
    expect(fake.end).not.toHaveBeenCalled(); // Not by React mounting twice, either.
    fireEvent.click(screen.getByRole("button", { name: "Close server admin" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(document.querySelector(".drawer-scrim")!);
    expect(fake.end).toHaveBeenCalledTimes(3);
  });

  it("lists the users, deactivated and locked ones too", async () => {
    await open();
    expect(document.body.textContent).toMatch(/Synapse 1\.167\.1/);
    expect(screen.getByRole("status").textContent).toBe("2 users");
    const [ash, gone] = screen.getAllByRole("listitem");
    expect(within(ash).getByText("Admin")).toBeTruthy();
    expect(within(gone).getByText("Deactivated")).toBeTruthy();
    expect(within(gone).getByText("Locked")).toBeTruthy();
    expect(read.mock.calls.find(([p]) => p === "users")![1]).toEqual({ from: "0", limit: "50", guests: "false", deactivated: "true", locked: "true" });
  });

  it("lists the rooms", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Rooms" }));
    await settle();
    const [kitchen, unnamed] = rows();
    expect(kitchen).toMatch(/Kitchen#kitchen:hs1 person$/);
    expect(unnamed).toMatch(/Unnamed!b:hs3 people, not encryptedSpacePublic/);
  });

  it("gives a room without a name its alias, and still its ID", async () => {
    read.mockResolvedValue({ total_rooms: 1, rooms: [{ room_id: "!c:hs", canonical_alias: "#c:hs", joined_members: 2, encryption: "x" }] });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Rooms" }));
    await settle();
    expect(rows()[0]).toMatch(/#c:hs!c:hs2 people$/);
  });

  it("shows more, listing no one twice, and tries that page again when it fails", async () => {
    let fail = true;
    read.mockImplementation(async (page, q) => {
      if (page !== "users") return {};
      if (q!.from === "0") return { total: 80, users: users(0, 50), next_token: "50" };
      if (fail) throw new AdminError("Too many requests.");
      return { total: 80, users: users(49, 31) };
    });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await settle();
    expect(rows()).toHaveLength(50);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(rows()).toHaveLength(80);
    expect(read.mock.lastCall![1]!.from).toBe("50");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("searches on the server once you stop typing, and drops an answer to an older search", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answers: Record<string, (v: unknown) => void> = {};
    read.mockImplementation((page, q) => (page === "users" && q!.name ? new Promise((ok) => (answers[q!.name] = ok)) : Promise.resolve({ total: 0, users: [] })));
    await open();
    const type = async (value: string) => {
      fireEvent.change(screen.getByRole("searchbox", { name: "Find a user" }), { target: { value } });
      await act(async () => void vi.advanceTimersByTime(300));
    };
    await type("a");
    await type("al");
    await act(async () => answers.al({ total: 1, users: [{ name: "@al:hs" }] }));
    await act(async () => answers.a({ total: 1, users: [{ name: "@ann:hs" }] }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatch(/@al:hs/);
    expect(screen.getByRole("status").textContent).toBe("1 user found");
  });
});
