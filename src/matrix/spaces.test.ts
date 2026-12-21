import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { addableRooms, addToSpace, leaveSpace, roomsInSpace, spaceLeavePlan, topLevelSpaces } from "./spaces";

interface Spec {
  space?: boolean;
  membership?: string;
  children?: Record<string, string[]>; // child id -> via
  order?: string;
  name?: string;
}

function fakeClient(specs: Record<string, Spec>): MatrixClient {
  const rooms = new Map<string, Room>();
  for (const [id, s] of Object.entries(specs)) {
    rooms.set(id, {
      roomId: id,
      name: s.name ?? id,
      isSpaceRoom: () => !!s.space,
      getMyMembership: () => s.membership ?? "join",
      getAccountData: (type: string) =>
        type === "org.matrix.msc3230.space_order" && s.order !== undefined ? { getContent: () => ({ order: s.order }) } : undefined,
      currentState: {
        getStateEvents: () =>
          Object.entries(s.children ?? {}).map(([child, via]) => ({ getStateKey: () => child, getContent: () => ({ via }) })),
      },
    } as unknown as Room);
  }
  return { getRoom: (id: string) => rooms.get(id) ?? null, getVisibleRooms: () => [...rooms.values()] } as unknown as MatrixClient;
}

describe("spaces", () => {
  const client = fakeClient({
    "!work": { space: true, name: "Acme", children: { "!eng": ["hs"], "!general": ["hs"], "!gone": [] } },
    // A link back to its parent: a cycle, so the first by name ("Acme") goes on the rail.
    "!eng": { space: true, name: "Engineering", children: { "!backend": ["hs"], "!work": ["hs"] } },
    "!general": {},
    "!backend": {},
    "!gone": {},
    "!fun": { space: true, children: { "!games": ["hs"] }, order: "a" },
    "!games": {},
    "!invited": { space: true, membership: "invite" },
    "!lonely": {},
  });

  it("lists joined top-level spaces, in their saved order, then by name", () => {
    expect(topLevelSpaces(client).map((s) => s.roomId)).toEqual(["!fun", "!work"]);
  });

  it("gathers a space's rooms through its subspaces, once, without the subspaces or removed links", () => {
    expect([...roomsInSpace(client, "!work")].sort()).toEqual(["!backend", "!general"]);
    expect([...roomsInSpace(client, "!fun")]).toEqual(["!games"]);
  });

  it("keeps spaces that only list each other (a cycle) on the rail, once", () => {
    const c = fakeClient({
      "!x": { space: true, children: { "!y": ["hs"] } },
      "!y": { space: true, children: { "!x": ["hs"] } },
    });
    expect(topLevelSpaces(c).map((s) => s.roomId)).toEqual(["!x"]);
  });

  it("doesn't promote a space under a cycle, and sorts cycles with the other roots", () => {
    // B and C list each other; B also lists A, which sorts first by name.
    const c = fakeClient({
      "!a": { space: true, name: "A" },
      "!b": { space: true, name: "B", children: { "!c": ["hs"], "!a": ["hs"] } },
      "!c": { space: true, name: "C", children: { "!b": ["hs"] } },
      "!z": { space: true, name: "Z" },
    });
    expect(topLevelSpaces(c).map((s) => s.roomId)).toEqual(["!b", "!z"]);
    // A cycle with a saved order comes before a root without one.
    const d = fakeClient({
      "!b": { space: true, name: "B", children: { "!c": ["hs"] } },
      "!c": { space: true, name: "C", children: { "!b": ["hs"] }, order: "0" },
      "!a": { space: true, name: "A" },
    });
    expect(topLevelSpaces(d).map((s) => s.roomId)).toEqual(["!c", "!a"]);
  });

  it("doesn't follow subspaces you haven't joined", () => {
    const c = fakeClient({
      "!a": { space: true, children: { "!b": ["hs"] } },
      "!b": { space: true, membership: "invite", children: { "!secret": ["hs"] } },
    });
    expect([...roomsInSpace(c, "!a")]).toEqual([]);
  });
});

describe("leaving a space", () => {
  const v = ["hs"];
  const specs = (): Record<string, Spec & { children?: Record<string, string[]> }> => ({
    "!work": { space: true, children: { "!eng": v, "!lunch": v, "!shared": v, "!left": v, "!invited": v } },
    "!eng": { space: true, children: { "!build": v } },
    "!lunch": {},
    "!shared": {},
    "!left": { membership: "leave" },
    "!invited": { membership: "invite" },
    "!build": {},
    "!home": { space: true, children: { "!shared": v } },
  });
  const withLeave = (specsNow: Record<string, Spec>, fail: string[] = []) => {
    const c = fakeClient(specsNow);
    const leave = vi.fn(async (id: string) => {
      if (fail.includes(id)) throw new Error("nope");
      return {};
    });
    Object.assign(c, { leave });
    return { c, leave, left: () => leave.mock.calls.map((x) => x[0]) };
  };

  it("could also leave the rooms you're in and subspaces, but not ones another of your spaces holds, invitations, or rooms you've left", () => {
    const plan = spaceLeavePlan(fakeClient(specs()), "!work");
    expect(plan.rooms.map((r) => r.roomId).sort()).toEqual(["!build", "!lunch"]);
    expect(plan.subspaces.map((r) => r.roomId)).toEqual(["!eng"]);
  });

  it("leaves just the space, or the rooms agreed to first, and says how each went", async () => {
    const { c, left, leave } = withLeave(specs(), ["!lunch"]);
    expect(await leaveSpace(c, "!work", [])).toEqual({ left: [], failed: [], spaceLeft: true });
    expect(left()).toEqual(["!work"]);
    leave.mockClear();
    expect(await leaveSpace(c, "!work", ["!build", "!eng", "!lunch"])).toEqual({ left: ["!build", "!eng"], failed: ["!lunch"], spaceLeft: true });
    expect(left().at(-1)).toBe("!work");
  });

  it("never leaves what wasn't agreed to, or what another space now holds", async () => {
    const now = specs();
    // Since the dialog opened: a new room in the space, and !home now holds !lunch too.
    now["!work"].children!["!new"] = v;
    now["!new"] = {};
    now["!home"].children!["!lunch"] = v;
    const { c, left } = withLeave(now);
    await leaveSpace(c, "!work", ["!build", "!eng", "!lunch"]);
    expect(left().sort()).toEqual(["!build", "!eng", "!work"]);
  });

  it("when the space itself can't be left, still says what was", async () => {
    const { c } = withLeave(specs(), ["!work"]);
    expect(await leaveSpace(c, "!work", ["!eng", "!build"])).toEqual({ left: ["!eng", "!build"], failed: [], spaceLeft: false });
  });

  it("keeps a room held by a subspace that wasn't agreed to, as that subspace stays", async () => {
    const now = specs();
    // Since the dialog offered !lunch: a new subspace in !work that also holds it.
    now["!work"].children!["!new-sub"] = v;
    now["!new-sub"] = { space: true, children: { "!lunch": v } };
    const { c, left } = withLeave(now);
    await leaveSpace(c, "!work", ["!build", "!eng", "!lunch"]);
    expect(left().sort()).toEqual(["!build", "!eng", "!work"]);
    // Planned with only some subspaces going, the others keep their rooms.
    expect(spaceLeavePlan(c, "!work", new Set()).rooms.map((r) => r.roomId)).toEqual([]);
  });

  it("keeps a subspace another space you stay in also holds, and its rooms", () => {
    const now = specs();
    now["!home"].children!["!eng"] = v;
    const plan = spaceLeavePlan(fakeClient(now), "!work");
    expect(plan.subspaces).toEqual([]);
    expect(plan.rooms.map((r) => r.roomId)).toEqual(["!lunch"]);
  });
});

describe("rooms to add to a space", () => {
  it("are those you're in, not spaces, not already linked (a removed link doesn't count), by name", () => {
    const client = fakeClient({
      "!work": { space: true, children: { "!linked": ["hs"], "!unlinked": [] } },
      "!linked": {},
      "!unlinked": { name: "Zed" },
      "!other": { space: true },
      "!invited": { membership: "invite" },
      "!b": { name: "beta" },
      "!a": { name: "Alpha" },
    });
    expect(addableRooms(client, client.getRoom("!work")!).map((r) => r.roomId)).toEqual(["!a", "!b", "!unlinked"]);
  });
});

describe("adding a room to a space", () => {
  function withSend(specs: Parameters<typeof fakeClient>[0]) {
    const client = fakeClient(specs) as unknown as Record<string, unknown>;
    client.getDomain = () => "hs";
    client.sendStateEvent = vi.fn(async () => ({}));
    return client as unknown as MatrixClient & { sendStateEvent: ReturnType<typeof vi.fn> };
  }

  it("links it through your server", async () => {
    const client = withSend({ "!work": { space: true, children: { "!gone": [] } }, "!gone": {} });
    await addToSpace(client, "!work", "!gone");
    expect(client.sendStateEvent).toHaveBeenCalledWith("!work", "m.space.child", { via: ["hs"] }, "!gone");
  });

  it("leaves a link that's already there as it is", async () => {
    const client = withSend({ "!work": { space: true, children: { "!a": ["elsewhere.org", "hs"] } }, "!a": {} });
    await addToSpace(client, "!work", "!a");
    expect(client.sendStateEvent).not.toHaveBeenCalled();
  });
});

