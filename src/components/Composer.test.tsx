import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Composer } from "./Composer";
import { forgetDrafts } from "./drafts";
import { FailedEdit } from "./Message";
import { NavigateContext } from "./navigate";

const ME = "@me:hs";

function original(body = "hello") {
  return new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body }, sender: ME, event_id: "$orig", room_id: "!r" });
}

function setup(opts: { fail?: boolean; threadId?: string; replyTo?: MatrixEvent; onCancelReply?: () => void; pane?: boolean } = {}) {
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
    setRoomTopic: vi.fn(async () => ({})),
    sendStateEvent: vi.fn(async () => ({})),
    invite: vi.fn(async () => ({})),
    joinRoom: vi.fn(async () => ({ roomId: "!joined" })),
    leave: vi.fn(async () => ({})),
  } as unknown as MatrixClient & Record<string, ReturnType<typeof vi.fn>>;
  const room = {
    roomId: "!r",
    name: "Room",
    getMember: () => null,
    hasEncryptionStateEvent: () => false,
    maySendMessage: () => true,
    getEventForTxnId: (t: string) => (t === "txn1" ? echo : undefined),
    getLiveTimeline: () => ({ getEvents: () => [] }),
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
    currentState: { getStateEvents: () => ({ getContent: () => ({ membership: "join", displayname: "Me", avatar_url: "mxc://a/b" }) }) },
    getJoinedMembers: () => [],
    getMembers: () => [],
    loadMembersIfNeeded: async () => true,
  } as unknown as Room;
  const onEdit = vi.fn();
  const onEditLast = vi.fn(() => true);
  const navigate = vi.fn();
  const view = (editing: MatrixEvent | null) => (
    <ClientContext.Provider value={client}>
      <NavigateContext.Provider value={navigate}>
      <Composer room={room} replyTo={opts.replyTo ?? null} onCancelReply={opts.onCancelReply ?? (() => {})} editing={editing} onEdit={onEdit} onEditLast={onEditLast} threadId={opts.threadId} />
      </NavigateContext.Provider>
    </ClientContext.Provider>
  );
  const r = render(view(null), opts.pane ? { container: document.body.appendChild(Object.assign(document.createElement("section"), { className: "room" })) } : undefined);
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  return { client, room, onEdit, onEditLast, rerender: (e: MatrixEvent | null) => r.rerender(view(e)), box, echo, navigate };
}

afterEach(() => {
  cleanup();
  document.querySelector("section.room")?.remove();
  forgetDrafts();
});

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
    maySendMessage: () => true,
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

describe("slash commands", () => {
  async function type(t: ReturnType<typeof setup>, value: string) {
    fireEvent.change(t.box(), { target: { value, selectionStart: value.length } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
  }
  const sent = (t: ReturnType<typeof setup>) => (t.client.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[2];

  it("sends /me as an emote, and a face before a message, as written", async () => {
    const t = setup();
    await type(t, "/me waves");
    expect(sent(t)).toMatchObject({ msgtype: "m.emote", body: "waves" });
    await type(t, "/shrug *fine*");
    expect(sent(t)).toMatchObject({ msgtype: "m.text", body: "¯\\_(ツ)_/¯ *fine*" });
    expect(sent(t).formatted_body).toContain("¯\\_(ツ)_/¯ <em>fine</em>");
  });

  it("sends /plain without Markdown, /spoiler hidden, and //… as a message starting with a slash", async () => {
    const t = setup();
    await type(t, "/plain *as is*");
    expect(sent(t)).toEqual({ msgtype: "m.text", body: "*as is*", "m.mentions": { user_ids: [] } });
    await type(t, "/spoiler <b>Snape</b> did it");
    expect(sent(t)).toMatchObject({ body: "[Spoiler]", formatted_body: "<span data-mx-spoiler>&lt;b&gt;Snape&lt;/b&gt; did it</span>" });
    await type(t, "//me is a command");
    expect(sent(t)).toMatchObject({ msgtype: "m.text", body: "/me is a command" });
  });

  it("sets the topic and your name here, keeping the rest of your membership", async () => {
    const t = setup();
    await type(t, "/topic Plans for Friday");
    expect(t.client.setRoomTopic).toHaveBeenCalledWith("!r", "Plans for Friday");
    expect(t.box().value).toBe("");
    await type(t, "/nick Captain");
    expect(t.client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.member", { membership: "join", displayname: "Captain", avatar_url: "mxc://a/b" }, ME);
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("invites someone, joins a room and goes there, and says what's wrong, keeping the text", async () => {
    const t = setup();
    await type(t, "/invite @bob:hs");
    expect(t.client.invite).toHaveBeenCalledWith("!r", "@bob:hs");
    await type(t, "/join #lobby:hs");
    expect(t.client.joinRoom).toHaveBeenCalledWith("#lobby:hs", {});
    expect(t.navigate).toHaveBeenCalledWith({ roomId: "!joined" });
    await type(t, "/invite bob");
    expect(screen.getByRole("alert").textContent).toContain("isn't someone's address");
    expect(t.box().value).toBe("/invite bob");
    (t.client.setRoomTopic as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Forbidden"));
    await type(t, "/topic nope");
    expect(screen.getByRole("alert").textContent).toBe("Couldn't run /topic: Forbidden");
    expect(t.box().value).toBe("/topic nope");
  });

  it("asks before /leave", async () => {
    const t = setup();
    await type(t, "/leave");
    expect(t.client.leave).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Leave" })));
    expect(t.client.leave).toHaveBeenCalledWith("!r");
  });

  it("asks before sending an unknown command as a message", async () => {
    const t = setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await type(t, "/frobnicate now");
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(t.box().value).toBe("/frobnicate now");
    await type(t, "/frobnicate now");
    expect(sent(t)).toMatchObject({ body: "/frobnicate now" });
    confirm.mockRestore();
  });

  it("suggests commands as you type one, completing with Tab or Enter", async () => {
    const t = setup();
    fireEvent.change(t.box(), { target: { value: "/sh", selectionStart: 3 } });
    const list = screen.getByRole("listbox", { name: "Commands" });
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("/shrug")]);
    fireEvent.keyDown(t.box(), { key: "Tab" });
    expect(t.box().value).toBe("/shrug ");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
    // A command typed in full: Enter runs it.
    fireEvent.change(t.box(), { target: { value: "/leave", selectionStart: 6 } });
    await act(async () => {
      fireEvent.keyDown(t.box(), { key: "Enter" });
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("dropping files on the conversation", () => {
  const drop = (items: unknown[]) => fireEvent.drop(document.querySelector(".room")!, { dataTransfer: { types: ["Files"], items, files: [] } });
  const item = (name: string, isDirectory = false) => ({ kind: "file", getAsFile: () => new File(["x"], name), webkitGetAsEntry: () => ({ isDirectory }) });

  it("asks before sending them, and says folders can't be", () => {
    const t = setup({ pane: true });
    drop([item("a.txt"), item("b.txt")]);
    expect(within(screen.getByRole("dialog")).getByText("Send these 2 files?")).toBeTruthy();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Cancel"));
    drop([item("folder", true)]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/Folders can't be sent/);
  });

  it("takes none during an edit", () => {
    const t = setup({ pane: true });
    t.rerender(original());
    drop([item("a.txt")]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/edit/);
  });
});

describe("emoticons (#236)", () => {
  const T = "insertText";
  const put = (t: ReturnType<typeof setup>, value: string, inputType: string, at = value.length) => fireEvent.input(t.box(), { target: { value, selectionStart: at, selectionEnd: at }, inputType });
  // One key at a time, as typed at `at`.
  const type = (t: ReturnType<typeof setup>, keys: string, at = t.box().value.length) => {
    t.box().setSelectionRange(at, at);
    fireEvent.keyDown(t.box(), { key: "a" });
    for (const k of keys) {
      const { value, selectionStart: c } = t.box();
      put(t, value.slice(0, c) + k + value.slice(c), T, c + 1);
    }
  };
  const enter = (t: ReturnType<typeof setup>) => act(async () => void fireEvent.keyDown(t.box(), { key: "Enter" }));
  const sent = (t: ReturnType<typeof setup>) => (t.client.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[2];

  it("turns one into its emoji at the space after it, and back at Backspace", async () => {
    const t = setup();
    type(t, "hi :P");
    expect(t.box().value).toBe("hi :P");
    type(t, " ");
    expect(t.box().value).toBe("hi 😛 ");
    put(t, "hi 😛", "deleteContentBackward");
    expect(t.box().value).toBe("hi :P ");
    // Brought back on purpose: it's sent as typed.
    await enter(t);
    expect(sent(t).body).toBe("hi :P");
  });

  it("deletes the space some other way without bringing it back", () => {
    const t = setup();
    type(t, "hi :P ");
    t.box().setSelectionRange(5, 5);
    fireEvent.keyDown(t.box(), { key: "Delete" });
    put(t, "hi 😛", "deleteContentForward", 5);
    expect(t.box().value).toBe("hi 😛");
  });

  it("turns one in the middle of the text", () => {
    const t = setup();
    type(t, "hi there");
    type(t, ":) ", 3);
    expect(t.box().value).toBe("hi 🙂 there");
    expect(t.box().selectionStart).toBe("hi 🙂 ".length);
  });

  it("turns one typed at the end when you send, or save an edit", async () => {
    const t = setup();
    type(t, "hello :)");
    await enter(t);
    expect(sent(t).body).toBe("hello 🙂");
    expect(t.box().value).toBe("");
    t.rerender(original("fine"));
    type(t, " :D");
    await enter(t);
    expect(sent(t)["m.new_content"].body).toBe("fine 😄");
  });

  it("leaves what was already in an edited message alone", async () => {
    const t = setup();
    t.rerender(original("fine :)"));
    type(t, " ");
    expect(t.box().value).toBe("fine :) ");
    await enter(t);
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("still turns it when you've changed something before it", async () => {
    const t = setup();
    type(t, "see you :)");
    type(t, "Hey, ", 0);
    await enter(t);
    expect(sent(t).body).toBe("Hey, see you 🙂");
  });

  it("also when it was the whole text, or with a space typed after it then", async () => {
    const t = setup();
    type(t, ":)");
    type(t, "Hi ", 0);
    await enter(t);
    expect(sent(t).body).toBe("Hi 🙂");
    type(t, "see you :)");
    type(t, "Hey, ", 0);
    type(t, " ");
    expect(t.box().value).toBe("Hey, see you 🙂 ");
  });

  it("forgets what was typed in an edit once it's canceled", async () => {
    const t = setup();
    const message = original("fine :)");
    t.rerender(message);
    put(t, "fine :", "deleteContentBackward");
    type(t, ")");
    t.rerender(null);
    t.rerender(message);
    await enter(t);
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("doesn't take a message with the same text as your draft for one you typed", async () => {
    const t = setup();
    type(t, "fine :)");
    t.rerender(original("fine :)"));
    await enter(t);
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("leaves pasted text alone, also with a space after it, and when sent", async () => {
    const t = setup();
    put(t, "see you :)", "insertFromPaste");
    type(t, " ");
    expect(t.box().value).toBe("see you :) ");
    put(t, "see you :)", "deleteContentBackward");
    await enter(t);
    expect(sent(t).body).toBe("see you :)");
    // A paste over everything that happens to add one space.
    type(t, "Al :)");
    t.box().setSelectionRange(0, 5);
    fireEvent.keyDown(t.box(), { key: "v", ctrlKey: true });
    put(t, "Al :) ", "insertFromPaste");
    expect(t.box().value).toBe("Al :) ");
  });
});
