import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

const composerProps: Record<string, unknown>[] = [];
vi.mock("./Message", () => ({
  Message: ({ event, anchorPrefix }: { event: MatrixEvent; anchorPrefix?: string }) => (
    <article data-testid="msg" id={`${anchorPrefix ?? "evt-"}${event.getId()}`}>
      {event.getId()}
    </article>
  ),
}));
vi.mock("./Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    composerProps.push(props);
    return <div data-testid="composer" />;
  },
}));
vi.mock("../matrix/roomName", () => ({ roomDisplayName: () => "Room", useRoomNames: () => 0 }));

const { ThreadPanel } = await import("./ThreadPanel");

function message(id: string, sender = "@a:hs", thread?: string) {
  const relates = thread ? { "m.relates_to": { rel_type: "m.thread", event_id: thread, is_falling_back: true } } : {};
  return new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: id, ...relates }, sender, event_id: id, room_id: "!r", origin_server_ts: 1000 });
}

function setup(opts: { replies?: MatrixEvent[]; thread?: boolean } = {}) {
  const root = message("$root");
  const replies = opts.replies ?? [message("$1", "@b:hs", "$root"), message("$2", "@c:hs", "$root")];
  const thread = Object.assign(new EventEmitter(), {
    id: "$root",
    rootEvent: root,
    length: replies.length,
    replyToEvent: replies[replies.length - 1] ?? null,
    events: [root, ...replies],
    liveTimeline: { getPaginationToken: () => null },
  });
  const room = Object.assign(new EventEmitter(), {
    roomId: "!r",
    // As the SDK says of a reply in this thread.
    eventShouldLiveIn: (e: MatrixEvent) =>
      e.threadRootId === "$root" && e.getId() !== "$root"
        ? { shouldLiveInRoom: false, shouldLiveInThread: true, threadId: "$root" }
        : { shouldLiveInRoom: true, shouldLiveInThread: false },
    getThread: () => (opts.thread === false ? null : thread),
    findEventById: (id: string) => (id === "$root" ? root : undefined),
    getThreadUnreadNotificationCount: () => 0,
  }) as unknown as Room;
  const sendReadReceipt = vi.fn(async () => ({}));
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", sendReadReceipt }) as unknown as MatrixClient;
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <ThreadPanel room={room} threadId="$root" onClose={onClose} />
    </ClientContext.Provider>,
  );
  return { sendReadReceipt, onClose, thread, room, client };
}

beforeEach(() => {
  composerProps.length = 0;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the thread panel", () => {
  it("shows the root, how many replies, then the replies, and replies in the thread", () => {
    setup();
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$root", "$1", "$2"]);
    expect(screen.getByRole("separator").textContent).toBe("2 replies");
    expect(composerProps.at(-1)?.threadId).toBe("$root");
  });

  it("marks the newest reply read, never the root", () => {
    const { sendReadReceipt } = setup();
    expect(sendReadReceipt).toHaveBeenCalledTimes(1);
    expect((sendReadReceipt.mock.calls[0] as unknown[])[0]).toMatchObject({ event: { event_id: "$2" } });
  });

  it("sends no receipt for your own reply, or with no replies", () => {
    const { sendReadReceipt } = setup({ replies: [message("$1", "@b:hs", "$root"), message("$mine", "@me:hs", "$root")] });
    expect(sendReadReceipt).not.toHaveBeenCalled();
    cleanup();
    const again = setup({ replies: [] });
    expect(again.sendReadReceipt).not.toHaveBeenCalled();
    expect(screen.getByRole("separator").textContent).toBe("No replies yet");
  });

  it("shows a message that has no thread yet, ready for its first reply", () => {
    setup({ thread: false });
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$root"]);
    expect(screen.getByRole("separator").textContent).toBe("No replies yet");
  });

  it("closes with Escape and its close button", () => {
    const { onClose } = setup();
    fireEvent.keyDown(screen.getByRole("complementary", { name: "Thread" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close thread" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows a new reply as it arrives", async () => {
    const { thread } = setup();
    const reply = message("$3", "@b:hs", "$root");
    thread.events.push(reply);
    await act(async () => {
      thread.emit("Room.timeline", reply, undefined);
    });
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$root", "$1", "$2", "$3"]);
  });

  it("shows a failed reply, which the SDK keeps in no timeline, even before the thread exists", async () => {
    const { room, client } = setup({ thread: false });
    const failed = message("~!r:t1", "@me:hs", "$root");
    failed.setStatus(EventStatus.NOT_SENT);
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", failed, room);
    });
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$root", "~!r:t1"]);
  });

  it("gives its rows their own ids, apart from the room's", () => {
    setup();
    expect(screen.getAllByTestId("msg").map((m) => m.id)).toEqual(["thread-evt-$root", "thread-evt-$1", "thread-evt-$2"]);
  });
});
