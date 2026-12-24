import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Message, SLOW_SEND_MS } from "./Message";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The classes of your own message once it has had this status for `after` ms. */
function classesAt(status: EventStatus | null, after = SLOW_SEND_MS): DOMTokenList {
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getIgnoredUsers: () => [],
    supportsThreads: () => false,
    getCrypto: () => undefined,
    getAccountData: () => undefined,
  }) as unknown as MatrixClient;
  const room = Object.assign(new EventEmitter(), {
    roomId: "!r",
    getAccountData: () => undefined,
    getMember: () => null,
    findEventById: () => undefined,
    getThread: () => null,
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    getJoinedMembers: () => [],
    getJoinedMemberCount: () => 2,
    getInvitedMemberCount: () => 0,
    hasEncryptionStateEvent: () => false,
    getLiveTimeline: () => ({ getEvents: () => [] }),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({ getEvents: () => [] }) }),
    relations: { getChildEventsForEvent: () => undefined },
  }) as unknown as Room;
  const event = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: "@me:hs", event_id: "$m", room_id: "!r", origin_server_ts: 1 });
  event.setStatus(status);
  const { container } = render(
    <ClientContext.Provider value={client}>
      <Message room={room} event={event} continuation={false} onReply={() => {}} onEdit={() => {}} />
    </ClientContext.Provider>,
  );
  act(() => void vi.advanceTimersByTime(after));
  return container.querySelector("article")!.classList;
}

describe("a message being sent", () => {
  it("is dimmed only once sending has taken a while (#221)", () => {
    expect(classesAt(EventStatus.SENDING, SLOW_SEND_MS - 1).contains("sending")).toBe(false);
  });

  it("counts as sent once the server has it, before it comes back in a sync (#221)", () => {
    expect(classesAt(EventStatus.SENDING).contains("sending")).toBe(true);
    cleanup();
    expect(classesAt(EventStatus.ENCRYPTING).contains("sending")).toBe(true);
    cleanup();
    expect(classesAt(EventStatus.SENT).contains("sending")).toBe(false);
    cleanup();
    expect(classesAt(null).contains("sending")).toBe(false);
    cleanup();
    expect(classesAt(EventStatus.NOT_SENT).contains("failed")).toBe(true);
  });
});
