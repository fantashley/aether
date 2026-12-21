import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { viewingThread } from "../matrix/threads";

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

function setup(
  opts: {
    replies?: MatrixEvent[];
    thread?: boolean;
    focus?: { eventId: string; n: number };
    older?: MatrixEvent[][];
    loaded?: boolean;
    onOpenPerson?: (id: string) => void;
    mention?: { userId: string; name: string } | null;
  } = {},
) {
  const root = message("$root");
  const replies = opts.replies ?? [message("$1", "@b:hs", "$root"), message("$2", "@c:hs", "$root")];
  const thread = Object.assign(new EventEmitter(), {
    id: "$root",
    rootEvent: root,
    length: replies.length,
    replyToEvent: replies[replies.length - 1] ?? null,
    events: [root, ...replies],
    liveTimeline: { getPaginationToken: () => (opts.older?.length ? "more" : null) },
    initialEventsFetched: opts.loaded ?? true,
  });
  let threadShown = opts.thread !== false;
  const room = Object.assign(new EventEmitter(), {
    roomId: "!r",
    // As the SDK says of a reply in this thread.
    eventShouldLiveIn: (e: MatrixEvent) =>
      e.threadRootId === "$root" && e.getId() !== "$root"
        ? { shouldLiveInRoom: false, shouldLiveInThread: true, threadId: "$root" }
        : { shouldLiveInRoom: true, shouldLiveInThread: false },
    getThread: () => (threadShown ? thread : null),
    findEventById: (id: string) => (id === "$root" ? root : undefined),
    getThreadUnreadNotificationCount: () => 0,
  }) as unknown as Room;
  const sendReadReceipt = vi.fn(async () => ({}));
  // Each page of earlier replies goes before the ones loaded.
  const paginateEventTimeline = vi.fn(async () => {
    const page = opts.older!.shift()!;
    thread.events.splice(1, 0, ...page);
    thread.emit("Room.timeline", page[0], undefined);
    return true;
  });
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => [], sendReadReceipt, paginateEventTimeline }) as unknown as MatrixClient;
  const onClose = vi.fn();
  const tree = (focus?: { eventId: string; n: number }) => (
    <ClientContext.Provider value={client}>
      <ThreadPanel room={room} threadId="$root" onClose={onClose} focus={focus} onOpenPerson={opts.onOpenPerson} mention={opts.mention} />
    </ClientContext.Provider>
  );
  const r = render(tree(opts.focus));
  const refocus = (focus: { eventId: string; n: number }) => r.rerender(tree(focus));
  // The thread appearing, as the SDK announces it.
  const appear = () => {
    threadShown = true;
    (room as unknown as EventEmitter).emit("Thread.new", thread);
  };
  return { sendReadReceipt, onClose, thread, room, client, paginateEventTimeline, refocus, appear };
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

  it("opens the person a mention in the thread links to, and leaves other links alone", () => {
    const onOpenPerson = vi.fn();
    setup({ onOpenPerson });
    const timeline = document.querySelector(".thread-timeline")!;
    const pill = document.createElement("a");
    pill.href = "https://matrix.to/#/%40bob%3Ahs";
    const other = document.createElement("a");
    other.href = "https://example.com/";
    timeline.append(pill, other);
    expect(fireEvent.click(pill)).toBe(false);
    expect(onOpenPerson).toHaveBeenCalledWith("@bob:hs");
    expect(fireEvent.click(other)).toBe(true);
    fireEvent.click(pill, { metaKey: true });
    expect(onOpenPerson).toHaveBeenCalledTimes(1);
  });

  it("passes a person to mention to its own composer", () => {
    const mention = { userId: "@bob:hs", name: "Bob" };
    setup({ mention });
    expect(composerProps.at(-1)!.mention).toBe(mention);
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

  it("shows and highlights a reply it was asked to, and stops following the latest", async () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    const { sendReadReceipt } = setup({ focus: { eventId: "$1", n: 1 } });
    expect(scrolled).toContain("thread-evt-$1");
    expect(document.getElementById("thread-evt-$1")!.classList.contains("jump-target")).toBe(true);
    // Not at the latest reply, so it isn't marked read.
    expect(sendReadReceipt).not.toHaveBeenCalled();
  });

  it("loads earlier replies until the one asked for is there, marking nothing read meanwhile", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const { paginateEventTimeline, sendReadReceipt } = setup({
      focus: { eventId: "$old", n: 1 },
      older: [[message("$mid", "@b:hs", "$root")], [message("$old", "@b:hs", "$root")]],
    });
    // While it looks, it isn't at the latest replies: their notifications aren't held back.
    expect(viewingThread("!r", "$root")).toBe(false);
    for (let i = 0; i < 4; i++) await act(async () => {});
    expect(paginateEventTimeline).toHaveBeenCalledTimes(2);
    expect(document.getElementById("thread-evt-$old")!.classList.contains("jump-target")).toBe(true);
    expect(sendReadReceipt).not.toHaveBeenCalled();
  });

  it("waits for a thread that isn't there yet, or still loading, before giving up on the reply", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    // No thread when the link opens the panel, then a thread whose first replies are still on their way.
    const w = setup({ thread: false, replies: [], focus: { eventId: "$target", n: 1 }, loaded: false });
    await act(async () => w.appear());
    expect(viewingThread("!r", "$root")).toBe(false);
    // Its replies arrive: the one asked for, and a newer one.
    const target = message("$target", "@b:hs", "$root");
    const newer = message("$newer", "@b:hs", "$root");
    w.thread.events.push(target, newer);
    w.thread.initialEventsFetched = true;
    await act(async () => {
      w.thread.emit("Room.timelineReset", undefined);
    });
    expect(document.getElementById("thread-evt-$target")!.classList.contains("jump-target")).toBe(true);
    // Shown, but the newest reply below it isn't, so it isn't marked read.
    expect(w.sendReadReceipt).not.toHaveBeenCalled();
  });

  it("gives each request its own allowance of pages", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    // Eleven pages of one reply each, oldest last.
    const pages = Array.from({ length: 11 }, (_, i) => [message(`$p${i + 1}`, "@b:hs", "$root")]);
    const { paginateEventTimeline, refocus } = setup({ focus: { eventId: "$p10", n: 1 }, older: pages });
    for (let i = 0; i < 25; i++) await act(async () => {});
    expect(paginateEventTimeline).toHaveBeenCalledTimes(10);
    expect(document.getElementById("thread-evt-$p10")).not.toBeNull();
    // Then a link to an older reply, in the same open thread.
    refocus({ eventId: "$p11", n: 2 });
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(paginateEventTimeline).toHaveBeenCalledTimes(11);
    expect(document.getElementById("thread-evt-$p11")!.classList.contains("jump-target")).toBe(true);
  });

  it("always takes the highlight off again, even when replies arrive meanwhile", async () => {
    vi.useFakeTimers();
    try {
      Element.prototype.scrollIntoView = vi.fn();
      const { thread } = setup({ focus: { eventId: "$1", n: 1 } });
      const row = document.getElementById("thread-evt-$1")!;
      expect(row.classList.contains("jump-target")).toBe(true);
      const reply = message("$3", "@b:hs", "$root");
      thread.events.push(reply);
      await act(async () => {
        thread.emit("Room.timeline", reply, undefined);
      });
      act(() => {
        vi.advanceTimersByTime(2600);
      });
      expect(row.classList.contains("jump-target")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("someone you've ignored, in a thread", () => {
  it("hides their root and replies, keeps the others', and shows them again once unignored", async () => {
    const { client } = setup({ replies: [message("$1", "@b:hs", "$root"), message("$2", "@a:hs", "$root")] });
    // The root and $2 are from @a:hs.
    Object.assign(client, { getIgnoredUsers: () => ["@a:hs"] });
    const changed = () =>
      act(async () => {
        (client as unknown as EventEmitter).emit("accountData", { getType: () => "m.ignored_user_list" });
        await new Promise((r) => requestAnimationFrame(r));
      });
    await changed();
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$1"]);
    expect(screen.getByText("A message from someone you've ignored.")).toBeTruthy();
    Object.assign(client, { getIgnoredUsers: () => [] });
    await changed();
    expect(screen.getAllByTestId("msg").map((m) => m.textContent)).toEqual(["$root", "$1", "$2"]);
  });
});
