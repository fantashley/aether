import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { uploadFile } from "../matrix/media";
import { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { ProfilePanel } from "./ProfilePanel";
import { useOwnProfile } from "../matrix/profile";

vi.mock("../matrix/media", async (actual) => ({ ...(await actual<typeof import("../matrix/media")>()), uploadFile: vi.fn(async () => "mxc://hs/new") }));

afterEach(cleanup);

function show(opts: { setDisplayName?: () => Promise<unknown>; avatar?: string } = {}) {
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getSafeUserId: () => "@me:hs",
    getDeviceId: () => "OWN",
    getCrypto: () => undefined,
    getDevices: async () => ({ devices: [] }),
    getHomeserverUrl: () => "https://hs",
    getUser: () => null,
    getProfileInfo: vi.fn(async () => ({ displayname: "Ash", avatar_url: opts.avatar })),
    setDisplayName: vi.fn(opts.setDisplayName ?? (async () => ({}))),
    setAvatarUrl: vi.fn(async () => ({})),
    mxcUrlToHttp: () => null,
  });
  vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockRejectedValue(new Error("404"));
  const onClose = vi.fn();
  const ui = (close: () => void) => (
    <ClientContext.Provider value={client as unknown as MatrixClient}>
      <ProfilePanel onClose={close} />
    </ClientContext.Provider>
  );
  const r = render(ui(onClose));
  return { client, onClose, rerender: (close: () => void) => r.rerender(ui(close)) };
}

const settle = () => act(async () => {});
const nameBox = () => screen.getByRole("textbox", { name: "Display name" }) as HTMLInputElement;

describe("the profile drawer", () => {
  it("closes on Escape, but not from under a dialog", async () => {
    const { onClose } = show();
    await settle();
    const over = document.body.appendChild(document.createElement("div"));
    over.setAttribute("aria-modal", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    over.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says which version this is, with its release notes", async () => {
    show();
    await settle();
    const notes = screen.getByRole("link", { name: "Release notes" });
    expect(notes.getAttribute("href")).toBe("https://github.com/fantashley/aether/releases");
    expect(notes.parentElement!.textContent).toMatch(/^Aether \d+\.\d+\.\d+( \(\w+\))? · /);
  });

  it("shows your name and ID, and saves a new name", async () => {
    const { client } = show();
    await settle();
    expect(nameBox().value).toBe("Ash");
    expect(screen.getByText(/Your Matrix ID is @me:hs/)).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(nameBox(), { target: { value: "Ashley" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await settle();
    expect(client.setDisplayName).toHaveBeenCalledWith("Ashley");
    expect(screen.getByRole("status").textContent).toBe("Saved");
    // The field shows the name now saved, not the old one.
    expect(nameBox().value).toBe("Ashley");
  });

  it("says why a name wasn't saved, and keeps what you typed", async () => {
    show({ setDisplayName: async () => Promise.reject(new Error("Too many requests")) });
    await settle();
    fireEvent.change(nameBox(), { target: { value: "Ashley" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Too many requests");
    expect(nameBox().value).toBe("Ashley");
  });

  it("cancels an edit back to your name", async () => {
    show();
    await settle();
    fireEvent.change(nameBox(), { target: { value: "Someone" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(nameBox().value).toBe("Ash");
  });

  it("changes and removes your picture", async () => {
    const { client } = show({ avatar: "mxc://hs/old" });
    await settle();
    fireEvent.change(screen.getByLabelText("Choose a picture"), { target: { files: [new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "me.png", { type: "image/png" })] } });
    await settle();
    expect(client.setAvatarUrl).toHaveBeenCalledWith("mxc://hs/new");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    expect(client.setAvatarUrl).toHaveBeenLastCalledWith("");
    // Shown as removed straight away.
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("offers no Remove without a picture, and closes on Escape", async () => {
    const { onClose } = show();
    await settle();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("the profile drawer, while things change around it", () => {
  it("keeps a picture that didn't save, to try again or dismiss", async () => {
    const { client } = show();
    await settle();
    vi.mocked(uploadFile).mockRejectedValueOnce(new Error("Network down"));
    const file = new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "me.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Choose a picture"), { target: { files: [file] } });
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Network down");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(vi.mocked(uploadFile)).toHaveBeenLastCalledWith(client, file);
    expect(client.setAvatarUrl).toHaveBeenCalledWith("mxc://hs/new");
    expect(screen.queryByRole("alert")).toBeNull();
    vi.mocked(uploadFile).mockRejectedValueOnce(new Error("Network down"));
    fireEvent.change(screen.getByLabelText("Choose a picture"), { target: { files: [file] } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tries again the change that failed: a failed removal never uploads an earlier picture", async () => {
    const { client } = show({ avatar: "mxc://hs/old" });
    await settle();
    vi.mocked(uploadFile).mockRejectedValueOnce(new Error("Network down"));
    fireEvent.change(screen.getByLabelText("Choose a picture"), { target: { files: [new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "new.png", { type: "image/png" })] } });
    await settle();
    client.setAvatarUrl.mockRejectedValueOnce(new Error("Server error"));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("remove your picture");
    const uploads = vi.mocked(uploadFile).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(vi.mocked(uploadFile).mock.calls.length).toBe(uploads);
    expect(client.setAvatarUrl).toHaveBeenLastCalledWith("");
  });

  it("offers no retry for a picture that can't be used, and keeps picture and name errors apart", async () => {
    show({ setDisplayName: async () => ({}) });
    await settle();
    fireEvent.change(screen.getByLabelText("Choose a picture"), { target: { files: [new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "me.svg", { type: "image/svg+xml" })] } });
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Pick a PNG");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.change(nameBox(), { target: { value: "Ashley" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Pick a PNG");
  });

  it("reads your profile afresh each time it opens, though the account bar keeps showing it", async () => {
    const client = Object.assign(new EventEmitter(), {
      getUserId: () => "@me:hs", getSafeUserId: () => "@me:hs", getDeviceId: () => "OWN", getCrypto: () => undefined, getDevices: async () => ({ devices: [] }), getHomeserverUrl: () => "https://hs",
      getUser: () => null,
      getProfileInfo: vi.fn(async () => ({ displayname: "Ash" })),
      mxcUrlToHttp: () => null,
    });
    // The account bar: subscribed all along.
    renderHook(() => useOwnProfile(client as unknown as MatrixClient));
    await settle();
    const before = client.getProfileInfo.mock.calls.length;
    const panel = () =>
      render(
        <ClientContext.Provider value={client as unknown as MatrixClient}>
          <ProfilePanel onClose={() => {}} />
        </ClientContext.Provider>,
      );
    panel().unmount();
    await settle();
    expect(client.getProfileInfo.mock.calls.length).toBe(before + 1);
    panel();
    await settle();
    expect(client.getProfileInfo.mock.calls.length).toBe(before + 2);
  });

  it("leaves your typing alone when the app re-renders around it", async () => {
    const { rerender } = show();
    await settle();
    nameBox().focus();
    rerender(() => {});
    rerender(() => {});
    expect(document.activeElement).toBe(nameBox());
  });
});

