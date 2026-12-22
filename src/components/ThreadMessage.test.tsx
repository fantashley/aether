import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room, type Thread } from "matrix-js-sdk";
import { EventEmitter } from "events";
import { ClientContext } from "../matrix/hooks";
import { Message } from "./Message";
import { ReportContext } from "./ReportDialog";
import { PinsContext } from "../matrix/pins";

vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));
afterEach(cleanup);
const report = vi.fn();
// Anything a fake doesn't define returns nothing (0 for counts).
const lenient = <T extends object>(o: T): T =>
  new Proxy(o, {
    get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : typeof k === "string" && /Count$/.test(k) ? () => 0 : () => undefined),
  });

function message(id: string, thread?: string) {
  const relates = thread ? { "m.relates_to": { rel_type: "m.thread", event_id: thread, is_falling_back: true } } : {};
  return new MatrixEvent({
    type: "m.room.message",
    content: { msgtype: "m.text", body: `text of ${id}`, ...relates },
    sender: "@a:hs",
    event_id: id,
    room_id: "!r",
    origin_server_ts: Date.now(),
  });
}

function setup(event: MatrixEvent, opts: { threads?: boolean; thread?: Partial<Thread> | null; events?: MatrixEvent[] } = {}) {
  let ignoredList: string[] = [];
  const client = lenient(Object.assign(new EventEmitter(), {
    getIgnoredUsers: () => ignoredList,
    getUserId: () => "@me:hs",
    supportsThreads: () => opts.threads ?? true,
    makeTxnId: () => "txn",
    sendEvent: vi.fn(async () => ({ event_id: "$re" })),
    redactEvent: vi.fn(async () => ({})),
  })) as unknown as MatrixClient & { sendEvent: ReturnType<typeof vi.fn> };
  const room = lenient({
    roomId: "!r",
    getMyMembership: () => "join",
    getMember: () => null,
    getJoinedMembers: () => [],
    getJoinedMemberCount: () => 2,
    getInvitedMemberCount: () => 0,
    findEventById: (id: string) => opts.events?.find((e) => e.getId() === id),
    getThread: (id: string) => (opts.thread && id === "$m" ? ({ id: "$m", events: [], ...opts.thread } as Thread) : null),
    getThreadUnreadNotificationCount: () => 0,
    getLiveTimeline: () => ({ getEvents: () => [] }),
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    relations: { getChildEventsForEvent: () => undefined },
  }) as unknown as Room;
  const onOpenThread = vi.fn();
  const ui = () => (
    <ClientContext.Provider value={client}>
      <ReportContext.Provider value={report}>
        <Message room={room} event={event} continuation={false} onReply={() => {}} onEdit={() => {}} onOpenThread={onOpenThread} />
      </ReportContext.Provider>
    </ClientContext.Provider>
  );
  const { rerender } = render(ui());
  // Change your ignore list, as account data arriving does.
  const ignore = (list: string[]) =>
    act(async () => {
      ignoredList = list;
      (client as unknown as EventEmitter).emit("accountData", { getType: () => "m.ignored_user_list" });
      await new Promise((r) => requestAnimationFrame(r));
    });
  return { client, onOpenThread, rerender: () => rerender(ui()), ignore };
}

describe("threads on a message", () => {
  it("offers Reply in thread, opening the message's thread", () => {
    const { onOpenThread } = setup(message("$m"));
    fireEvent.click(screen.getByRole("button", { name: "Reply in thread" }));
    expect(onOpenThread).toHaveBeenCalledWith("$m");
  });

  it("doesn't offer it inside a thread, or with threads off", () => {
    setup(message("$r", "$root"));
    expect(screen.queryByRole("button", { name: "Reply in thread" })).toBeNull();
    cleanup();
    setup(message("$m"), { threads: false });
    expect(screen.queryByRole("button", { name: "Reply in thread" })).toBeNull();
  });

  it("shows how many replied under a root, and opens the thread from there", () => {
    const last = message("$2", "$m");
    const { onOpenThread } = setup(message("$m"), { thread: { length: 2, replyToEvent: last } });
    const line = screen.getByRole("button", { name: /^2 replies.*Open thread$/ });
    fireEvent.click(line);
    expect(onOpenThread).toHaveBeenCalledWith("$m");
  });

  it("shows no line for a thread with no replies yet", () => {
    setup(message("$m"), { thread: { length: 0, replyToEvent: null } });
    expect(screen.queryByRole("button", { name: /Open thread$/ })).toBeNull();
  });

  it("reacts to a thread reply in its thread", async () => {
    const { client } = setup(message("$r", "$root"));
    fireEvent.click(screen.getByRole("button", { name: "React" }));
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: /👍/ })[0]);
    });
    expect(client.sendEvent).toHaveBeenCalledWith("!r", "$root", "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: "$r", key: "👍" } }, "txn");
  });
});

vi.mock("./ForwardDialog", () => ({ ForwardDialog: () => <div role="dialog" aria-label="Forward message" /> }));

describe("forwarding a message", () => {
  it("offers Forward on a sent message, opening the dialog", () => {
    setup(message("$m"));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByRole("dialog", { name: "Forward message" })).toBeTruthy();
  });

  it("closes the dialog if the message is deleted while it's open", () => {
    const e = message("$m");
    const { rerender } = setup(e);
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByRole("dialog", { name: "Forward message" })).toBeTruthy();
    // The timeline re-renders the message once it's redacted.
    e.makeRedacted(new MatrixEvent({ type: "m.room.redaction", redacts: "$m", event_id: "$x" }), { getMember: () => null } as unknown as Room);
    rerender();
    expect(screen.queryByRole("dialog", { name: "Forward message" })).toBeNull();
  });

  it("doesn't offer it on a deleted message", () => {
    const e = message("$m");
    e.makeRedacted(new MatrixEvent({ type: "m.room.redaction", redacts: "$m", event_id: "$x" }), { getMember: () => null } as unknown as Room);
    setup(e);
    expect(screen.queryByRole("button", { name: "Forward" })).toBeNull();
  });
});

describe("reporting a message", () => {
  it("is offered on someone else's, and not on your own or a deleted one", () => {
    const e = message("$m");
    setup(e);
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: e, shown: e, shownId: "$m" }));
    cleanup();
    // Edited: what's shown is the edit.
    const edit = new MatrixEvent({ type: "m.room.message", content: { "m.new_content": { msgtype: "m.text", body: "worse" }, "m.relates_to": { rel_type: "m.replace", event_id: "$m" } }, sender: "@a:hs", event_id: "$edit", room_id: "!r" });
    e.makeReplaced(edit);
    setup(e);
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ event: e, shown: edit, shownId: "$edit" }));
    cleanup();
    // The edit deleted: the message as first sent is back, though the server's bundle still has the edit.
    const reverted = message("$m");
    reverted.setUnsigned({ "m.relations": { "m.replace": { event_id: "$edit", content: {} } } } as never);
    setup(reverted);
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ shownId: "$m" }));
    cleanup();
    // An older server's bundle has only the edit's ID, and the message has its text.
    const legacy = message("$m");
    legacy.setUnsigned({ "m.relations": { "m.replace": { event_id: "$edit" } } } as never);
    setup(legacy);
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ shownId: "$edit" }));
    cleanup();
    setup(new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "mine" }, sender: "@me:hs", event_id: "$m", room_id: "!r", origin_server_ts: 1 }));
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    cleanup();
    const gone = message("$m");
    gone.makeRedacted(new MatrixEvent({ type: "m.room.redaction", redacts: "$m", event_id: "$x" }), { getMember: () => null } as unknown as Room);
    setup(gone);
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
  });
});

describe("a reply to someone you've ignored", () => {
  it("doesn't show their message in its quote, until you unignore them", async () => {
    const original = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "secret words" }, sender: "@pest:hs", event_id: "$o", room_id: "!r", origin_server_ts: 1 });
    const reply = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "answer", "m.relates_to": { "m.in_reply_to": { event_id: "$o" } } },
      sender: "@a:hs",
      event_id: "$m",
      room_id: "!r",
      origin_server_ts: 2,
    });
    const { ignore } = setup(reply, { events: [original] });
    expect(screen.getByText("secret words")).toBeTruthy();
    await ignore(["@pest:hs"]);
    expect(screen.queryByText("secret words")).toBeNull();
    expect(screen.getByText("Replying to someone you've ignored")).toBeTruthy();
    await ignore([]);
    expect(screen.getByText("secret words")).toBeTruthy();
  });
});


describe("a spoiler in a message", () => {
  it("stays hidden until clicked, and the first click doesn't follow a link in it", () => {
    const e = new MatrixEvent({
      type: "m.room.message",
      content: {
        msgtype: "m.text",
        body: "x",
        format: "org.matrix.custom.html",
        formatted_body: 'see <span data-mx-spoiler="">the <a href="https://example.com/">answer</a></span>',
      },
      sender: "@a:hs",
      event_id: "$m",
      room_id: "!r",
      origin_server_ts: 1,
    });
    setup(e);
    const spoiler = screen.getByRole("button", { name: "Spoiler. Show it" });
    const link = screen.getByText("answer");
    const first = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(spoiler.classList.contains("revealed")).toBe(true);
    expect(screen.queryByRole("button", { name: "Spoiler. Show it" })).toBeNull();
    const second = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
  });

  it("cancels a middle click on a hidden link, revealing it instead", () => {
    const e = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "x", format: "org.matrix.custom.html", formatted_body: '<span data-mx-spoiler=""><a href="https://example.com/">answer</a></span>' },
      sender: "@a:hs",
      event_id: "$m",
      room_id: "!r",
      origin_server_ts: 1,
    });
    setup(e);
    const spoiler = screen.getByRole("button", { name: "Spoiler. Show it" });
    const link = screen.getByText("answer");
    const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(true);
    expect(spoiler.classList.contains("revealed")).toBe(true);
    const again = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });

  it("reveals with Enter from the keyboard", () => {
    const e = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "x", format: "org.matrix.custom.html", formatted_body: '<span data-mx-spoiler="why">secret</span>' },
      sender: "@a:hs",
      event_id: "$m",
      room_id: "!r",
      origin_server_ts: 1,
    });
    setup(e);
    const spoiler = screen.getByRole("button", { name: "Spoiler: why. Show it" });
    fireEvent.keyDown(spoiler, { key: "Tab" });
    expect(spoiler.classList.contains("revealed")).toBe(false);
    fireEvent.keyDown(spoiler, { key: "Enter" });
    expect(spoiler.classList.contains("revealed")).toBe(true);
  });
});

describe("pinning a message", () => {
  function pinSetup(pins: { ids: string[]; can: boolean } | null) {
    const set = vi.fn(async () => {});
    const e = message("$m");
    const client = lenient(Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => [] })) as unknown as MatrixClient;
    const room = lenient({ roomId: "!r", getMember: () => null, relations: { getChildEventsForEvent: () => undefined }, findEventById: () => undefined }) as unknown as Room;
    render(
      <ClientContext.Provider value={client}>
        <PinsContext.Provider value={pins && { ...pins, set }}>
          <Message room={room} event={e} continuation={false} onReply={() => {}} onEdit={() => {}} />
        </PinsContext.Provider>
      </ClientContext.Provider>,
    );
    return { set };
  }

  it("pins, or unpins a pinned one, for those allowed", () => {
    const { set } = pinSetup({ ids: [], can: true });
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    expect(set).toHaveBeenCalledWith("$m", true);
    cleanup();
    const again = pinSetup({ ids: ["$m"], can: true });
    fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
    expect(again.set).toHaveBeenCalledWith("$m", false);
  });

  it("isn't offered to those not allowed, or outside a room's timeline", () => {
    pinSetup({ ids: [], can: false });
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    cleanup();
    pinSetup(null);
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
  });
});
