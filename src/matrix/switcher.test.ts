import { describe, expect, it } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { matchEntries, switcherEntries, type SwitcherEntry } from "./switcher";

const room = (id: string, opts: { name?: string; alias?: string | null; alt?: string[]; membership?: string; space?: boolean; ts?: number; peer?: string; members?: number } = {}) =>
  ({
    roomId: id,
    name: opts.name ?? id,
    getMyMembership: () => opts.membership ?? "join",
    isSpaceRoom: () => !!opts.space,
    getLastActiveTimestamp: () => opts.ts ?? 0,
    getCanonicalAlias: () => opts.alias ?? null,
    getAltAliases: () => opts.alt ?? [],
    getDMInviter: () => undefined,
    guessDMUserId: () => opts.peer ?? "@me:hs",
    getInvitedAndJoinedMemberCount: () => opts.members ?? 2,
    myUserId: "@me:hs",
    getJoinedMemberCount: () => 2,
    getInvitedMemberCount: () => 0,
    currentState: { getStateEvents: () => undefined },
  }) as unknown as Room;

const entry = (name: string, extra: { alias?: string; alt?: string[]; id?: string; person?: string } = {}): SwitcherEntry => ({
  room: room(extra.id ?? `!${name.replace(/\W/g, "")}:hs`, { alt: extra.alt }),
  name,
  alias: extra.alias ?? null,
  person: extra.person ?? null,
});

describe("finding a room to switch to", () => {
  it("ranks names that start with it, then a word that does, then any part, then addresses and IDs", () => {
    const list = [
      entry("Garden club", { alias: "#plants:hs" }),
      // More recent than the word match below, but only contains it.
      entry("Undesigned"),
      entry("The design crit"),
      entry("Designers"),
      entry("Ops", { alt: ["#design-ops:hs"] }),
      entry("Nothing here"),
    ];
    expect(matchEntries(list, "des").map((e) => e.name)).toEqual(["Designers", "The design crit", "Undesigned", "Ops"]);
    expect(matchEntries(list, "  PLANTS ").map((e) => e.name)).toEqual(["Garden club"]);
    expect(matchEntries(list, "!opshs").map((e) => e.name)).toEqual([]);
    expect(matchEntries(list, "!ops:hs").map((e) => e.name)).toEqual(["Ops"]);
  });

  it("keeps the most recent first among equals, and everything when nothing is typed", () => {
    const list = [entry("Book club"), entry("Board games")];
    expect(matchEntries(list, "bo").map((e) => e.name)).toEqual(["Book club", "Board games"]);
    expect(matchEntries(list, "")).toBe(list);
  });

  it("offers joined and invited rooms, not spaces or ones you've left, newest first", () => {
    const rooms = [
      room("!old:hs", { ts: 1 }),
      room("!new:hs", { ts: 9 }),
      room("!invite:hs", { membership: "invite", ts: 5 }),
      room("!left:hs", { membership: "leave", ts: 10 }),
      room("!space:hs", { space: true, ts: 10 }),
    ];
    const client = { getVisibleRooms: () => rooms, getUserId: () => "@me:hs" } as unknown as MatrixClient;
    expect(switcherEntries(client).map((e) => e.room.roomId)).toEqual(["!new:hs", "!invite:hs", "!old:hs"]);
  });

  it("finds a 1:1 by the other person's Matrix ID, even once it's named after them", () => {
    const rooms = [room("!dm:hs", { name: "Alice", peer: "@alice:example.org" }), room("!group:hs", { name: "Crew", peer: "@bob:hs", members: 5 })];
    const client = { getVisibleRooms: () => rooms, getUserId: () => "@me:hs" } as unknown as MatrixClient;
    const entries = switcherEntries(client);
    expect(entries.map((e) => e.person)).toEqual(["@alice:example.org", null]);
    expect(matchEntries(entries, "@alice:exa").map((e) => e.room.roomId)).toEqual(["!dm:hs"]);
    expect(matchEntries(entries, "@bob")).toEqual([]);
  });
});
