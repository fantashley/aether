import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Composer } from "./Composer";
import { FailedEdit } from "./Message";

const ME = "@me:hs";

function original(body = "hello") {
  return new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body }, sender: ME, event_id: "$orig", room_id: "!r" });
}

function setup(opts: { fail?: boolean; threadId?: string; replyTo?: MatrixEvent; onCancelReply?: () => void } = {}) {
  const echo = { status: EventStatus.NOT_SENT } as unknown as MatrixEvent;
  const client = {
    getUserId: () => ME,
    makeTxnId: () => "txn1",
    sendMessage: vi.fn(async () => {
      if (opts.fail) throw new Error("offline");
      return { event_id: "$edit" };
    }),
    sendTyping: vi.fn(async () => ({})),
    cancelPendingEvent: vi.fn(),
    getCrypto: () => undefined,
  } as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    name: "Room",
    getMember: () => null,
    hasEncryptionStateEvent: () => false,
    getEventForTxnId: (t: string) => (t === "txn1" ? echo : undefined),
    getLiveTimeline: () => ({ getEvents: () => [] }),
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
  } as unknown as Room;
  const onEdit = vi.fn();
  const onEditLast = vi.fn(() => true);
  const view = (editing: MatrixEvent | null) => (
    <ClientContext.Provider value={client}>
      <Composer room={room} replyTo={opts.replyTo ?? null} onCancelReply={opts.onCancelReply ?? (() => {})} editing={editing} onEdit={onEdit} onEditLast={onEditLast} threadId={opts.threadId} />
    </ClientContext.Provider>
  );
  const r = render(view(null));
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  return { client, room, onEdit, onEditLast, rerender: (e: MatrixEvent | null) => r.rerender(view(e)), box, echo };
}

afterEach(cleanup);

describe("editing in the composer", () => {
  it("fills in the message, saves an m.replace, and gives the draft back", async () => {
    const t = setup();
    fireEvent.change(t.box(), { target: { value: "my draft" } });
    const ev = original();
    t.rerender(ev);
    expect(t.box().value).toBe("hello");
    fireEvent.change(t.box(), { target: { value: "hello there" } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).toHaveBeenCalledWith(
      "!r",
      null,
      {
        msgtype: "m.text",
        body: "* hello there",
        "m.mentions": { user_ids: [] },
        "m.new_content": { msgtype: "m.text", body: "hello there", "m.mentions": { user_ids: [] } },
        "m.relates_to": { rel_type: "m.replace", event_id: "$orig" },
      },
    );
    expect(t.onEdit).toHaveBeenLastCalledWith(null);
    t.rerender(null);
    expect(t.box().value).toBe("my draft");
  });

  it("sends nothing for an unchanged or empty edit", async () => {
    const t = setup();
    t.rerender(original());
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    t.rerender(null);
    t.rerender(original());
    fireEvent.change(t.box(), { target: { value: "   " } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/can't be empty/);
  });

  it("on failure, leaves the edit with the SDK and touches nothing after", async () => {
    const t = setup({ fail: true });
    const ev = original();
    t.rerender(ev);
    fireEvent.change(t.box(), { target: { value: "new words" } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).toHaveBeenCalledTimes(1);
    expect(t.client.cancelPendingEvent).not.toHaveBeenCalled();
    expect(t.onEdit.mock.calls).toEqual([[null]]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("won't save an edit of a message deleted meanwhile, and keeps the text", async () => {
    const t = setup();
    const ev = original();
    t.rerender(ev);
    fireEvent.change(t.box(), { target: { value: "new words" } });
    ev.makeRedacted(
      new MatrixEvent({ type: "m.room.redaction", redacts: "$orig", content: {}, sender: ME, event_id: "$red", room_id: "!r" }),
      { getMember: () => null, findEventById: () => undefined } as never,
    );
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(t.onEdit).not.toHaveBeenCalled();
    expect(t.box().value).toBe("new words");
    expect(screen.getByRole("alert").textContent).toMatch(/can't be edited anymore/);
  });

  it("Escape cancels; Up in an empty composer edits the last message", () => {
    const t = setup();
    fireEvent.keyDown(t.box(), { key: "ArrowUp" });
    expect(t.onEditLast).toHaveBeenCalledTimes(1);
    fireEvent.change(t.box(), { target: { value: "typing" } });
    fireEvent.keyDown(t.box(), { key: "ArrowUp" });
    expect(t.onEditLast).toHaveBeenCalledTimes(1);
    t.rerender(original());
    fireEvent.keyDown(t.box(), { key: "Escape" });
    expect(t.onEdit).toHaveBeenLastCalledWith(null);
  });
});

describe("with a real parent", () => {
  it("a late failure changes nothing the user has moved on to", async () => {
    let reject!: (e: Error) => void;
    const client = {
      getUserId: () => ME,
      sendMessage: vi.fn(() => new Promise((_, r) => (reject = r))),
      sendTyping: vi.fn(async () => ({})),
      getCrypto: () => undefined,
    } as unknown as MatrixClient;
    const room = {
      roomId: "!r",
      name: "Room",
      getMember: () => null,
      hasEncryptionStateEvent: () => false,
      getLiveTimeline: () => ({ getEvents: () => [] }),
      eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    } as unknown as Room;
    const ev = original();
    let start!: (e: MatrixEvent | null) => void;
    function Parent() {
      const [editing, setEditing] = useState<MatrixEvent | null>(null);
      start = setEditing;
      return (
        <ClientContext.Provider value={client}>
          <Composer room={room} replyTo={null} onCancelReply={() => {}} editing={editing} onEdit={setEditing} onEditLast={() => false} />
        </ClientContext.Provider>
      );
    }
    render(<Parent />);
    const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: "my draft" } });
    act(() => start(ev));
    fireEvent.change(box(), { target: { value: "edited" } });
    await act(async () => {
      fireEvent.keyDown(box(), { key: "Enter" });
    });
    expect(box().value).toBe("my draft");
    fireEvent.change(box(), { target: { value: "my draft, longer" } });
    await act(async () => reject(new Error("offline")));
    expect(box().value).toBe("my draft, longer");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a failed edit on its message", () => {
  function edit(i: number, status: EventStatus | null) {
    const e = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: `* v${i}`, "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } },
      sender: ME,
      event_id: status ? `~edit${i}` : `$edit${i}`,
      room_id: "!r",
    });
    e.setStatus(status);
    return e;
  }

  function show(edits: MatrixEvent[], target = original()) {
    const client = {
      getUserId: () => ME,
      resendEvent: vi.fn(async () => ({})),
      cancelPendingEvent: vi.fn(),
    } as unknown as MatrixClient;
    const room = {
      getLiveTimeline: () => ({ getEvents: () => edits }),
      eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    } as unknown as Room;
    render(
      <ClientContext.Provider value={client}>
        <FailedEdit room={room} event={target} />
      </ClientContext.Provider>,
    );
    return { client, room };
  }

  it("retries the newest failed attempt, dropping older ones", () => {
    const edits = [edit(0, EventStatus.NOT_SENT), edit(1, EventStatus.NOT_SENT)];
    const { client, room } = show(edits);
    fireEvent.click(screen.getByText("Try again"));
    expect(client.resendEvent).toHaveBeenCalledWith(edits[1], room);
    expect(vi.mocked(client.cancelPendingEvent).mock.calls).toEqual([[edits[0]]]);
  });

  it("discards them all", () => {
    const edits = [edit(0, EventStatus.NOT_SENT), edit(1, EventStatus.NOT_SENT)];
    const { client } = show(edits);
    fireEvent.click(screen.getByText("discard it"));
    expect(vi.mocked(client.cancelPendingEvent).mock.calls).toEqual([[edits[0]], [edits[1]]]);
  });

  it("offers nothing for a failure a later edit superseded, even one that failed late", () => {
    // A was sending when B was saved; A failed afterwards.
    show([edit(0, EventStatus.NOT_SENT), edit(1, null)]);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    show([edit(0, EventStatus.NOT_SENT), edit(1, EventStatus.SENDING)]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("only discards once the message can't be edited", () => {
    const target = original();
    target.makeRedacted(
      new MatrixEvent({ type: "m.room.redaction", redacts: "$orig", content: {}, sender: ME, event_id: "$red", room_id: "!r" }),
      { getMember: () => null, findEventById: () => undefined } as never,
    );
    const edits = [edit(0, EventStatus.NOT_SENT)];
    const { client } = show(edits, target);
    expect(screen.queryByText("Try again")).toBeNull();
    fireEvent.click(screen.getByText("discard it"));
    expect(client.cancelPendingEvent).toHaveBeenCalledWith(edits[0]);
    expect(client.resendEvent).not.toHaveBeenCalled();
  });
});

describe("saving a new edit", () => {
  it("drops earlier failed attempts at it", async () => {
    const t = setup();
    const failedAttempt = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "* old", "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } },
      sender: ME,
      event_id: "~old",
      room_id: "!r",
    });
    failedAttempt.setStatus(EventStatus.NOT_SENT);
    (t.room as unknown as { getLiveTimeline: () => unknown }).getLiveTimeline = () => ({ getEvents: () => [failedAttempt] });
    t.rerender(original());
    fireEvent.change(t.box(), { target: { value: "newest" } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.cancelPendingEvent).toHaveBeenCalledWith(failedAttempt);
    expect(t.client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed attempt when the edit is saved unchanged", async () => {
    const t = setup();
    const failedAttempt = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "* old", "m.relates_to": { rel_type: "m.replace", event_id: "$orig" } },
      sender: ME,
      event_id: "~old",
      room_id: "!r",
    });
    failedAttempt.setStatus(EventStatus.NOT_SENT);
    (t.room as unknown as { getLiveTimeline: () => unknown }).getLiveTimeline = () => ({ getEvents: () => [failedAttempt] });
    t.rerender(original());
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.cancelPendingEvent).not.toHaveBeenCalled();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });
});

describe("Markdown and quotes", () => {
  function plain() {
    const t = setup();
    const type = (value: string, caret = value.length) => {
      fireEvent.change(t.box(), { target: { value } });
      t.box().setSelectionRange(caret, caret);
    };
    return { ...t, type };
  }

  it("sends a code block as HTML, with the Markdown as its body", async () => {
    const t = plain();
    t.type("```\nx < 1\n```");
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", null, {
      msgtype: "m.text",
      body: "```\nx < 1\n```",
      format: "org.matrix.custom.html",
      formatted_body: "<pre><code>x &lt; 1\n</code></pre>",
      "m.mentions": { user_ids: [] },
    });
  });

  it("sends a plain message without HTML", async () => {
    const t = plain();
    t.type("just words");
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", null, { msgtype: "m.text", body: "just words", "m.mentions": { user_ids: [] } });
  });

  it("lets Enter add lines inside an open code block", async () => {
    for (const draft of ["```\nfirst line", "````\n```", "```\n~~~", "```\n```js"]) {
      const t = plain();
      t.type(draft);
      await act(async () => {
        fireEvent.keyDown(t.box(), { key: "Enter" });
      });
      expect(t.client.sendMessage).not.toHaveBeenCalled();
      cleanup();
    }
  });
});

describe("replying in a thread", () => {
  it("sends to the thread, and says so", async () => {
    const t = setup({ threadId: "$root" });
    expect(t.box().placeholder).toBe("Reply in thread");
    fireEvent.change(t.box(), { target: { value: "in the thread" } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", "$root", { msgtype: "m.text", body: "in the thread", "m.mentions": { user_ids: [] } });
  });
});

describe("Escape while replying", () => {
  it("cancels the reply and is handled there, so a panel around it stays open", () => {
    const onCancelReply = vi.fn();
    const target = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: "@b:hs", event_id: "$t", room_id: "!r" });
    const t = setup({ threadId: "$root", replyTo: target, onCancelReply });
    fireEvent.change(t.box(), { target: { value: "draft" } });
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    t.box().dispatchEvent(event);
    expect(onCancelReply).toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(t.box().value).toBe("draft");
  });
});
