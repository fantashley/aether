import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { IPushRule, MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { RoomSection } from "./Sidebar";

const app = vi.hoisted(() => ({ ios: false }));
vi.mock("../native", async (original) => ({
  ...(await original<typeof import("../native")>()),
  get isIOSApp() {
    return app.ios;
  },
}));
vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));
vi.mock("../matrix/roomName", () => ({ roomDisplayName: (_c: unknown, room: { name: string }) => room.name, useRoomNames: () => 0 }));

afterEach(() => {
  cleanup();
  app.ios = false;
});

function openMenu({ quiet = false, encrypted = false, muted = false, actions = [] as string[] } = {}) {
  const rule = { rule_id: "!a", enabled: true, default: false, actions } as unknown as IPushRule;
  const mute = { rule_id: "!a", enabled: true, actions: [], conditions: [{ kind: "event_match", key: "room_id", pattern: "!a" }] };
  const pushRules = { global: { override: muted ? [mute] : [], room: quiet ? [rule] : [] } };
  const client = {
    pushRules,
    http: { authedRequest: async () => pushRules },
    addPushRule: vi.fn(async () => ({})),
    deletePushRule: vi.fn(async () => ({})),
    setPushRuleActions: vi.fn(async () => ({})),
    setPushRuleEnabled: vi.fn(async () => ({})),
  };
  const room = {
    roomId: "!a",
    name: "Garden",
    tags: {},
    getMyMembership: () => "join",
    getLiveTimeline: () => ({ getEvents: () => [] }),
    hasEncryptionStateEvent: () => encrypted,
  } as unknown as Room;
  render(
    <ClientContext.Provider value={client as unknown as MatrixClient}>
      <RoomSection
        group="rooms"
        items={[{ room, group: "rooms", unread: 0, highlight: 0, marked: false }]}
        pref={{}}
        filtering={false}
        onChange={() => {}}
        selectedId={null}
        onSelect={() => {}}
      />
    </ClientContext.Provider>,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: /^Garden/ }), { clientX: 10, clientY: 10 });
  return client;
}
const choice = (name: RegExp) => screen.getByRole("menuitemradio", { name });
const choose = (name: RegExp) => act(async () => fireEvent.click(choice(name)));

describe("what a room notifies about, in its menu", () => {
  it("shows which is chosen, and changes it", async () => {
    let client = openMenu();
    expect(choice(/all messages/).getAttribute("aria-checked")).toBe("true");
    expect(choice(/mentions only/).getAttribute("aria-checked")).toBe("false");
    await choose(/mentions only/);
    expect(client.addPushRule).toHaveBeenCalledWith("global", "room", "!a", { actions: [] });
    cleanup();
    client = openMenu({ quiet: true });
    expect(choice(/mentions only/).getAttribute("aria-checked")).toBe("true");
    await choose(/all messages/);
    expect(client.deletePushRule).toHaveBeenCalledWith("global", "room", "!a");
  });

  it("changes nothing when the one chosen is chosen again", async () => {
    for (const [quiet, actions, name] of [[false, [], /all messages/], [true, [], /mentions only/], [true, ["dont_notify"], /mentions only/]] as [boolean, string[], RegExp][]) {
      const client = openMenu({ quiet, actions });
      await choose(name);
      for (const change of [client.addPushRule, client.deletePushRule, client.setPushRuleActions, client.setPushRuleEnabled]) expect(change).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("says when another app muted the room, and can undo it", async () => {
    openMenu();
    expect(screen.queryByRole("menuitemradio", { name: /nothing/ })).toBeNull();
    cleanup();
    const client = openMenu({ muted: true });
    expect(choice(/nothing/).getAttribute("aria-checked")).toBe("true");
    for (const name of [/all messages/, /mentions only/]) expect(choice(name).getAttribute("aria-checked")).toBe("false");
    await choose(/all messages/);
    expect(client.deletePushRule).toHaveBeenCalledWith("global", "override", "!a");
  });

  it("says in the iPhone app what mentions only means for an encrypted room", () => {
    const hint = /only while Aether is open/;
    openMenu({ encrypted: true });
    expect(screen.queryByText(hint)).toBeNull();
    cleanup();
    app.ios = true;
    openMenu();
    expect(screen.queryByText(hint)).toBeNull();
    cleanup();
    openMenu({ encrypted: true });
    expect(choice(/mentions only/).textContent).toMatch(hint);
  });
});
