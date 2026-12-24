import { EventEmitter } from "events";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createClient, MatrixEvent, Room, type MatrixClient } from "matrix-js-sdk";
import { MatrixRTCSessionEvent } from "matrix-js-sdk/lib/matrixrtc";
import { afterEach, expect, it, vi } from "vitest";
import { describeState, timelineKind } from "../matrix/events";
import { ClientContext } from "../matrix/hooks";
import { CallBar } from "./CallBar";

afterEach(cleanup);

it("shows who's in the room's call, as they come and go", () => {
  const session = Object.assign(new EventEmitter(), { memberships: [] as { userId: string; isExpired(): boolean }[] });
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => ["@bad:hs"], matrixRTC: { getRoomSession: () => session } }) as unknown as MatrixClient;
  const room = Object.assign(new EventEmitter(), { roomId: "!r", membersLoaded: () => true, getMember: (id: string) => ({ name: id[1].toUpperCase() }) }) as unknown as Room;
  render(
    <ClientContext.Provider value={client}>
      <CallBar room={room} />
    </ClientContext.Provider>,
  );
  const now = (...ids: string[]) => {
    act(() => {
      session.memberships = ids.map((userId) => ({ userId, isExpired: () => userId === "@old:hs" }));
      session.emit(MatrixRTCSessionEvent.MembershipsChanged);
    });
    return screen.queryByRole("status")?.textContent ?? null;
  };
  expect(screen.queryByRole("status")).toBeNull();
  // Each person once, however many devices they're on.
  expect(now("@ana:hs", "@ana:hs", "@old:hs", "@bad:hs")).toBe("Call in progressAJoin from Element");
  expect(now("@ana:hs", "@me:hs")).toBe("Call in progressA, You");
  expect(now("@ana:hs", "@bo:hs", "@cy:hs", "@di:hs", "@ed:hs")).toBe("Call in progressA, B, C and 2 moreJoin from Element");
  expect(now("@bad:hs")).toBeNull();
  expect(now()).toBeNull();
});

it("loads the room's members when someone in the call isn't known yet", async () => {
  const client = createClient({ baseUrl: "https://hs", userId: "@me:hs", deviceId: "D" });
  const room = new Room("!r:hs", client, "@me:hs", { lazyLoadMembers: true });
  let n = 0;
  const state = (type: string, sender: string, key: string, content: object) => new MatrixEvent({ type, sender, state_key: key, content, event_id: `$${++n}`, room_id: "!r:hs", origin_server_ts: Date.now() });
  const member = (id: string, displayname: string) => state("m.room.member", id, id, { membership: "join", displayname });
  const joins = (id: string) =>
    state("org.matrix.msc3401.call.member", id, `_${id}_D_m.call`, { application: "m.call", call_id: "", scope: "m.room", device_id: "D", expires: 9e6, focus_active: { type: "livekit", focus_selection: "oldest_membership" }, foci_preferred: [] });
  room.currentState.setStateEvents([member("@me:hs", "Me"), joins("@ana:hs")]);
  const load = vi.spyOn(room, "loadMembersIfNeeded").mockRejectedValueOnce(new Error("offline"));
  load.mockImplementation(async () => {
    room.currentState.markOutOfBandMembersStarted();
    room.currentState.setOutOfBandMembers([member("@ana:hs", "Ana"), member("@bo:hs", "Bo")]);
    return true;
  });
  render(
    <ClientContext.Provider value={client}>
      <CallBar room={room} />
    </ClientContext.Provider>,
  );
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("status")).toBeNull();
  // The next change in the call tries again.
  act(() => void room.currentState.setStateEvents([joins("@bo:hs")]));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Ana, Bo"));
  expect(load).toHaveBeenCalledTimes(2);
});

it("says in the conversation that a call was started, unless that was taken back", () => {
  const notice = (content: object) => new MatrixEvent({ type: "org.matrix.msc4075.rtc.notification", sender: "@ana:hs", event_id: "$c", content });
  const room = { getMember: () => ({ name: "Ana" }) } as unknown as Room;
  const started = notice({ sender_ts: 1, lifetime: 30_000 });
  expect(timelineKind(started)).toBe("state");
  expect(describeState(room, started)).toBe("Ana started a call");
  expect(timelineKind(notice({}))).toBe("hidden");
  expect(timelineKind(notice({ lifetime: "junk", more: 1 }))).toBe("hidden");
  expect(timelineKind(notice({ msc4354_sticky_key: "m.call#ROOM" }))).toBe("hidden");
});
