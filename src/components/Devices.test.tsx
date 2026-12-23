import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixClient } from "matrix-js-sdk";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api";
import { ClientContext } from "../matrix/hooks";
import { useRef } from "react";
import { Devices } from "./Devices";
import { useModal } from "./useModal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const asksPassword = (over: object = {}) =>
  Object.assign(new Error("auth"), { httpStatus: 401, data: { session: "s1", flows: [{ stages: ["m.login.password"] }], ...over } });
const metadata = (actions?: string[]) => ({ account_management_uri: "https://auth.hs/account/?x=1", account_management_actions_supported: actions });

function show(opts: { auth?: object; trusted?: boolean; slowCrypto?: boolean; remove?: (ids: string[], auth?: object) => Promise<object>; oauth?: { accountUrl?: string } } = {}) {
  vi.spyOn(MatrixClient.prototype, "getAuthMetadata").mockImplementation(async () => (opts.auth ? (opts.auth as never) : Promise.reject(new Error("404"))));
  let devices = [
    { device_id: "OLD", display_name: "Old laptop", last_seen_ts: 1000, last_seen_ip: "1.2.3.4" },
    { device_id: "OWN", display_name: "Aether", last_seen_ts: 5 },
    { device_id: "BOT", last_seen_ts: 3000 },
  ];
  const signed: Record<string, boolean | null> = { OWN: opts.trusted ?? true, OLD: false, BOT: null };
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getSafeUserId: () => "@me:hs",
    getDeviceId: () => "OWN",
    getCrypto: () => ({
      getUserDeviceInfo: () => (opts.slowCrypto ? new Promise(() => {}) : Promise.resolve(new Map())),
      getDeviceVerificationStatus: async (_: string, id: string) => (signed[id] === null ? null : { crossSigningVerified: signed[id] }),
    }),
    getDevices: vi.fn(async () => ({ devices })),
    getHomeserverUrl: () => "https://hs",
    setDeviceDetails: vi.fn(async (id: string, b: { display_name: string }) => {
      devices = devices.map((d) => (d.device_id === id ? { ...d, ...b } : d));
      return {};
    }),
    deleteMultipleDevices: vi.fn(async (ids: string[], auth?: object) => {
      await opts.remove?.(ids, auth);
      devices = devices.filter((d) => !ids.includes(d.device_id));
      return {};
    }),
  });
  render(
    <ClientContext.Provider value={client as unknown as MatrixClient}>
      <Devices oauth={opts.oauth} />
    </ClientContext.Provider>,
  );
  return { client, signed, drop: (id: string) => (devices = devices.filter((d) => d.device_id !== id)) };
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
const rows = () => screen.getAllByRole("listitem").map((li) => li.textContent!);
const click = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const submit = async () => {
  fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);
  await settle();
};

describe("signed-in devices", () => {
  it("lists this device first, then the latest used, each with its standing", async () => {
    show();
    await settle();
    const [own, bot, old] = rows();
    expect(own).toMatch(/^AetherThis deviceVerified/);
    expect(bot).toMatch(/^BOTNo encryption/);
    expect(old).toMatch(/^Old laptopNot verifiedLast used .*1\.2\.3\.4ID: OLD/);
    // This one is signed out from the sidebar.
    expect(screen.queryByRole("button", { name: "Sign out Aether" })).toBeNull();
  });

  it("doesn't vouch for other devices while this one isn't verified", async () => {
    show({ trusted: false });
    await settle();
    const [own, bot, old] = rows();
    expect(own).toContain("Not verified");
    expect(bot + old).not.toMatch(/erified|No encryption/);
  });

  it("shows the list without waiting for encryption's answer", async () => {
    show({ slowCrypto: true });
    await settle();
    expect(rows()).toHaveLength(3);
    expect(rows().join()).not.toMatch(/erified|No encryption/);
  });

  it("takes back what it said of a device as soon as trust changes, even if the list can't be read", async () => {
    const { client, signed } = show();
    signed.OLD = true;
    await settle();
    expect(rows()[2]).toContain("Verified");
    client.getDevices.mockRejectedValue(new Error("offline"));
    signed.OWN = false;
    act(() => void client.emit(CryptoEvent.KeysChanged, {}));
    expect(rows().join()).not.toMatch(/erified/); // Before anything is read again.
    await settle();
    expect(rows()[0]).toContain("Not verified");
    expect(rows()[2]).not.toMatch(/erified/);
  });

  it("renames a device; Escape cancels only that", async () => {
    const { client } = show();
    await settle();
    await click("Rename Old laptop");
    const box = screen.getByRole("textbox", { name: "Device name" });
    expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(false); // Prevented: the drawer stays.
    await settle();
    await click("Rename Old laptop");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: " Spare " } });
    await click("Save");
    expect(client.setDeviceDetails).toHaveBeenCalledExactlyOnceWith("OLD", { display_name: "Spare" });
    expect(rows()[2]).toContain("Spare");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename Spare" }));
  });

  it("signs one out with the password the server asks for, after a wrong try", async () => {
    const { client } = show({
      remove: async (_, auth) => {
        const a = auth as { password?: string } | undefined;
        if (a?.password !== "right") throw asksPassword(a ? { errcode: "M_FORBIDDEN", session: "s2" } : {});
        return {};
      },
    });
    await settle();
    await click("Sign out Old laptop");
    expect(client.deleteMultipleDevices).not.toHaveBeenCalled();
    await submit();
    expect(screen.queryByRole("alert")).toBeNull();
    const box = () => screen.getByLabelText("Your account's password") as HTMLInputElement;
    expect(document.activeElement).toBe(box());
    fireEvent.change(box(), { target: { value: "wrong" } });
    await submit();
    expect(screen.getByRole("alert").textContent).toContain("isn't right");
    expect(box().value).toBe("");
    fireEvent.change(box(), { target: { value: "right" } });
    await submit();
    expect(client.deleteMultipleDevices).toHaveBeenLastCalledWith(["OLD"], {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: "@me:hs" },
      password: "right",
      session: "s2",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Signed-in devices");
    expect(rows()).toHaveLength(2);
  });

  it("signs out all others, never this one", async () => {
    const { client } = show();
    await settle();
    await click("Sign out all other devices");
    await submit();
    expect(client.deleteMultipleDevices).toHaveBeenCalledExactlyOnceWith(["BOT", "OLD"], undefined);
    expect(rows()).toHaveLength(1);
  });

  it("doesn't keep the password after an error, and starts over", async () => {
    let n = 0;
    const { client } = show({ remove: async () => Promise.reject(++n === 2 ? new Error("connection lost") : asksPassword()) });
    await settle();
    await click("Sign out Old laptop");
    await submit();
    fireEvent.change(screen.getByLabelText("Your account's password"), { target: { value: "secret" } });
    await submit();
    expect(screen.getByRole("alert").textContent).toContain("connection lost");
    expect(screen.queryByLabelText("Your account's password")).toBeNull();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    await submit();
    expect(client.deleteMultipleDevices).toHaveBeenLastCalledWith(["OLD"], undefined);
    expect((screen.getByLabelText("Your account's password") as HTMLInputElement).value).toBe("");
  });

  it("takes a device off the list though its dialog was closed meanwhile, leaving a newer dialog open", async () => {
    let finish = () => {};
    show({ remove: () => new Promise((r) => (finish = () => r({}))) });
    await settle();
    await click("Sign out Old laptop");
    await submit();
    await click("Close");
    await click("Sign out BOT");
    finish();
    await settle();
    expect(screen.queryByText("Old laptop")).toBeNull();
    expect(screen.getByRole("dialog").textContent).toContain("Sign out BOT?");
  });

  it("leaves the keys to a dialog opened over it", async () => {
    show();
    await settle();
    await click("Sign out Old laptop");
    const under = screen.getByRole("dialog").querySelector<HTMLElement>("button[type=submit]")!;
    under.focus();
    // As the verification dialog, when another device asks for one.
    function Over() {
      const box = useRef<HTMLDivElement>(null);
      useModal(box, null, under, "dialog");
      return (
        <div ref={box} tabIndex={-1} aria-modal="true" data-testid="over">
          <button>one</button>
          <button>two</button>
        </div>
      );
    }
    const { unmount } = render(<Over />);
    // Focus is its own at once (not on a button of it), and stays.
    expect(document.activeElement).toBe(screen.getByTestId("over"));
    for (const name of ["one", "two", "one"]) {
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement?.textContent).toBe(name);
    }
    act(() => under.focus()); // The one under it asking, for its password say.
    expect(document.activeElement?.textContent).toBe("one");
    // Even when what had focus is disabled meanwhile, as it works.
    (screen.getByText("one") as HTMLButtonElement).disabled = true;
    act(() => under.focus());
    expect(document.activeElement).toBe(screen.getByTestId("over"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("Sign out Old laptop?")).toBeTruthy();
    unmount();
    expect(document.activeElement).toBe(under);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("Sign out Old laptop?")).toBeNull();
  });

  it("says so when the server wants a confirmation it can't give, and keeps the device", async () => {
    show({ remove: async () => Promise.reject(asksPassword({ flows: [{ stages: ["m.login.sso"] }] })) });
    await settle();
    await click("Sign out Old laptop");
    await submit();
    expect(screen.getByRole("alert").textContent).toContain("can't give");
    expect(screen.queryByLabelText("Your account's password")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(rows()).toHaveLength(3);
  });

  it("links to the account's site where the server signs devices out there, and looks again on coming back", async () => {
    const { drop } = show({ auth: metadata(["org.matrix.device_delete", "org.matrix.devices_list"]) });
    await settle();
    const link = screen.getByRole("link", { name: /Sign out Old laptop/ }) as HTMLAnchorElement;
    expect(link.href).toBe("https://auth.hs/account/?x=1&action=org.matrix.device_delete&device_id=OLD");
    expect(link.rel).toContain("noopener");
    expect(screen.queryByRole("button", { name: /Sign out/ })).toBeNull();
    drop("OLD");
    fireEvent.focus(window);
    await settle();
    expect(rows()).toHaveLength(2);
  });

  it("uses the account page known from signing in when the server can't be asked", async () => {
    show({ oauth: { accountUrl: "https://auth.hs/account/" } });
    await settle();
    // Which device can't be said there: one link, not one for each.
    expect(screen.getAllByRole("link").map((a) => (a as HTMLAnchorElement).href)).toEqual(["https://auth.hs/account/"]);
    expect(screen.queryByRole("button", { name: /Sign out/ })).toBeNull();
  });

  it("never links to an account page that isn't HTTPS", async () => {
    show({ auth: { account_management_uri: "javascript:alert(1)" } });
    await settle();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(/couldn't find where/)).toBeTruthy();
  });
});
