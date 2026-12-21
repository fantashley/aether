import { describe, expect, it } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { roomsInSpace, topLevelSpaces } from "./spaces";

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
