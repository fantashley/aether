import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import type { Session } from "./matrix/session";

// The App's device lifecycle, with the client, the lock and the store mocked:
// what matters here is the order things happen in.

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const log: string[] = [];
const h = vi.hoisted(() => ({
  start: null as null | { resolve: (c: unknown) => void; reject: (e: unknown) => void },
  loggedOut: null as null | (() => void),
  again: null as null | ((why: string) => boolean),
  keepAdminFor: vi.fn((_id: string | null) => {}),
  onHandOver: null as null | (() => Promise<void>),
  signOut: null as null | { resolve: () => void },
  del: null as null | { resolve: () => void },
  release: null as null | (() => void),
  claimResult: null as null | Promise<unknown>,
}));

vi.mock("./matrix/session", async () => {
  class StartStopped extends Error {}
  class EncryptionNotStarted extends Error {}
  return {
    StartStopped,
    EncryptionNotStarted,
    loadSession: () => JSON.parse(localStorage.getItem("aether.session") ?? "null"),
    startClient: vi.fn((_s: Session, loggedOut: () => void, _mode: unknown, _signal: unknown, again: (why: string) => boolean) => {
      log.push("start");
      h.loggedOut = loggedOut;
      h.again = again;
      return new Promise((resolve, reject) => (h.start = { resolve, reject }));
    }),
    stopClient: vi.fn(() => log.push("stop")),
    signOut: vi.fn(() => {
      log.push("signOut begins");
      return new Promise<void>((r) => (h.signOut = { resolve: () => (log.push("signOut ends"), r()) }));
    }),
    endSessionLocally: vi.fn(async () => {
      log.push("clear");
    }),
  };
});

vi.mock("./matrix/crypto", () => ({
  canOwnDevices: () => true,
  claimDevice: vi.fn((_id: string, opts: { onHandOver: () => Promise<void> }) => {
    h.onHandOver = opts.onHandOver;
    return h.claimResult ?? Promise.resolve({ release: h.release! });
  }),
  deleteCryptoStore: vi.fn(() => {
    log.push("delete begins");
    return new Promise<void>((r) => (h.del = { resolve: () => (log.push("delete ends"), r()) }));
  }),
}));

vi.mock("./matrix/adminAccess", () => ({ keepAdminFor: h.keepAdminFor }));

vi.mock("./components/Shell", () => ({
  Shell: ({ onSignOut }: { onSignOut: () => void }) => <button onClick={onSignOut}>shell sign out</button>,
}));
vi.mock("./components/ServerAdmin", () => ({ AdminPanel: () => <p>admin panel</p> }));
vi.mock("./components/Login", () => ({ Login: () => <p>login screen</p> }));

const { App } = await import("./App");

const session: Session = { id: "s1", baseUrl: "https://hs.example.org", userId: "@me:example.org", accessToken: "t", deviceId: "D" };
const client = { stopClient() {} } as unknown as MatrixClient;
const tick = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** Sign out with that button, saying yes when asked. */
async function signOutBy(button: string) {
  fireEvent.click(screen.getByText(button));
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
}

beforeEach(() => {
  log.length = 0;
  localStorage.clear();
  localStorage.setItem("aether.session", JSON.stringify(session));
  h.claimResult = null;
  h.release = vi.fn(() => log.push("release"));
});

afterEach(() => cleanup());

describe("App device lifecycle", () => {
  it("ending during startup deletes the store only after the start settles, and lets go after deleting", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    expect(log).toEqual(["start"]);

    act(() => h.loggedOut!());
    await tick();
    expect(log).toEqual(["start"]); // waiting for the start

    await act(async () => h.start!.resolve(client));
    await tick();
    expect(log).toEqual(["start", "stop", "clear", "delete begins"]);

    await act(async () => h.del!.resolve());
    await tick();
    expect(log).toEqual(["start", "stop", "clear", "delete begins", "delete ends", "release"]);
    expect(screen.getByText("login screen")).toBeTruthy();
  });

  it("asks before signing out, and Cancel changes nothing", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    await act(async () => h.start!.resolve(client));
    await tick();
    fireEvent.click(screen.getByText("shell sign out"));
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("shell sign out")).toBeTruthy();
    expect(log).toEqual(["start"]);
  });

  it("a hand-over asked for during sign-out waits until the store is deleted", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    await act(async () => h.start!.resolve(client));
    await tick();

    await signOutBy("shell sign out");
    await tick();
    let handedOver = false;
    void h.onHandOver!().then(() => void (handedOver = true));
    await tick();
    expect(log).toEqual(["start", "stop", "signOut begins"]);
    expect(handedOver).toBe(false);

    await act(async () => h.signOut!.resolve());
    await tick();
    expect(log.slice(-2)).toEqual(["signOut ends", "delete begins"]);
    expect(h.release).not.toHaveBeenCalled();

    await act(async () => h.del!.resolve());
    await tick();
    expect(log.slice(-2)).toEqual(["delete ends", "release"]);
    expect(handedOver).toBe(true);
  });

  it("doesn't start with a session signed out or replaced while this tab waited for the device", async () => {
    const claim = deferred<unknown>();
    h.claimResult = claim.promise;
    render(<App finishingSignIn={null} />);
    await tick();
    localStorage.setItem("aether.session", JSON.stringify({ ...session, id: "s2" }));
    await act(async () => claim.resolve({ release: h.release! }));
    await tick();
    // This tab owns the gone session's device, so it deletes the store before letting go.
    expect(log).toEqual(["clear", "delete begins"]);
    await act(async () => h.del!.resolve());
    await tick();
    expect(log).toEqual(["clear", "delete begins", "delete ends", "release"]);
    expect(screen.getByText("login screen")).toBeTruthy();
  });

  it("still deletes, lets go and shows sign-in when clearing the session fails", async () => {
    const { endSessionLocally } = await import("./matrix/session");
    vi.mocked(endSessionLocally).mockImplementationOnce(async () => {
      log.push("clear fails");
      throw new DOMException("full", "QuotaExceededError");
    });
    render(<App finishingSignIn={null} />);
    await tick();
    await act(async () => h.start!.resolve(client));
    await tick();
    act(() => h.loggedOut!());
    await tick();
    await act(async () => h.del!.resolve());
    await tick();
    expect(log).toEqual(["start", "stop", "clear fails", "delete begins", "delete ends", "release"]);
    expect(screen.getByText("login screen")).toBeTruthy();
  });

  it("hands over a running client: stopped first, then let go", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    await act(async () => h.start!.resolve(client));
    await tick();
    await act(() => h.onHandOver!());
    expect(log).toEqual(["start", "stop", "release"]);
    expect(screen.getByText(/open in another tab/)).toBeTruthy();
  });
});

describe("admin access", () => {
  /** Whether what App said since the last look gave it up. */
  const ended = () => {
    const calls = h.keepAdminFor.mock.calls.splice(0);
    return calls.some(([id]) => id === null);
  };
  beforeEach(() => void h.keepAdminFor.mockClear());

  const running = async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    await act(async () => h.start!.resolve(client));
    await tick();
  };

  it("is kept from the page's start until the client runs, as it may be on its way", async () => {
    await running();
    expect(h.keepAdminFor).toHaveBeenCalledWith("s1");
    expect(ended()).toBe(false);
  });

  it("has its view wherever there's a client, whatever the shell shows", async () => {
    await running();
    expect(screen.getByText("admin panel")).toBeTruthy();
    act(() => h.loggedOut!());
    await tick();
    expect(screen.queryByText("admin panel")).toBeNull();
  });

  it("ends when the client is started again", async () => {
    await running();
    ended();
    await act(async () => void h.again!("store"));
    await tick();
    expect(log.filter((l) => l === "start")).toHaveLength(2);
    expect(ended()).toBe(true);
  });

  it("ends when the client can't start", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    expect(ended()).toBe(false);
    await act(async () => h.start!.reject(new Error("offline")));
    expect(screen.getByText(/Couldn't connect/)).toBeTruthy();
    expect(ended()).toBe(true);
  });

  it("ends when another tab takes the device", async () => {
    await running();
    ended();
    await act(async () => void (await h.onHandOver!()));
    expect(ended()).toBe(true);
  });

  it("ends at once on signing out, or when the session is over, not after the client has stopped", async () => {
    await running();
    ended();
    act(() => h.loggedOut!());
    expect(ended()).toBe(true);
    expect(log).not.toContain("clear");
    await tick();
    await act(async () => h.del!.resolve());
    cleanup();

    localStorage.setItem("aether.session", JSON.stringify(session));
    await running();
    ended();
    await signOutBy("shell sign out");
    expect(ended()).toBe(true);
    expect(log).not.toContain("signOut ends");
  });
});

describe("App when message keys can't be kept", () => {
  it("starts the client again each time it asks", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    for (let n = 2; n <= 4; n++) {
      await act(async () => void expect(h.again!("unsaved")).toBe(true));
      await act(async () => h.start!.resolve(client));
      await tick();
      expect(log.filter((l) => l === "start")).toHaveLength(n);
    }
  });

  it("says so, not that it couldn't connect, if encryption couldn't start and there's nothing to show", async () => {
    render(<App finishingSignIn={null} />);
    await tick();
    const { EncryptionNotStarted } = await import("./matrix/session");
    await act(async () => h.start!.reject(new EncryptionNotStarted("Encryption couldn't start: no database")));
    expect(screen.getByText(/Encryption couldn't start.*no database/)).toBeTruthy();
    expect(screen.queryByText(/Couldn't connect/)).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});
