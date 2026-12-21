import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room, type RoomMember } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Composer } from "./Composer";
import { mentionLink } from "../matrix/mentions";

const ME = "@me:hs";
const member = (userId: string, name: string) => ({ userId, name, rawDisplayName: name, getMxcAvatarUrl: () => null }) as unknown as RoomMember;
const MEMBERS = [member("@ann:hs", "Ann Lee"), member("@bob:hs", "Bob"), member(ME, "Me")];

afterEach(cleanup);

function setup(opts: { replyTo?: MatrixEvent; onCancelReply?: () => void } = {}) {
  const client = {
    getUserId: () => ME,
    makeTxnId: () => "txn1",
    sendMessage: vi.fn(async () => ({ event_id: "$x" })),
    sendTyping: vi.fn(async () => ({})),
    cancelPendingEvent: vi.fn(),
    getCrypto: () => undefined,
    mxcUrlToHttp: () => null,
  } as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    name: "Room",
    getMember: (id: string) => MEMBERS.find((m) => m.userId === id) ?? null,
    getJoinedMembers: () => MEMBERS,
    getJoinedMemberCount: () => MEMBERS.length,
    getInvitedMemberCount: () => 0,
    hasEncryptionStateEvent: () => false,
    getEventForTxnId: () => ({ status: EventStatus.SENT }),
    getLiveTimeline: () => ({ getEvents: () => [] }),
    eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }),
  } as unknown as Room;
  const onEdit = vi.fn();
  const view = (props: { editing?: MatrixEvent | null; mention?: { userId: string; name: string } | null } = {}) => (
    <ClientContext.Provider value={client}>
      <Composer
        room={room}
        replyTo={opts.replyTo ?? null}
        onCancelReply={opts.onCancelReply ?? (() => {})}
        editing={props.editing ?? null}
        onEdit={onEdit}
        onEditLast={() => false}
        mention={props.mention}
      />
    </ClientContext.Provider>
  );
  const r = render(view());
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const enter = () => act(async () => void fireEvent.keyDown(box(), { key: "Enter" }));
  return { client, room, box, type, enter, rerender: (p: Parameters<typeof view>[0]) => r.rerender(view(p)) };
}

describe("attaching a file", () => {
  it("keeps the message box focused when + is tapped, so the keyboard stays put as the file menu opens", () => {
    const t = setup();
    const attach = screen.getByRole("button", { name: "Attach a file" });
    // Not typing: nothing to keep.
    expect(fireEvent.pointerDown(attach)).toBe(true);
    t.box().focus();
    expect(fireEvent.pointerDown(attach)).toBe(false);
    expect(fireEvent.mouseDown(attach)).toBe(false);
    expect(document.activeElement).toBe(t.box());
  });
});

describe("mentioning people in the composer", () => {
  it("suggests members after @, and Enter picks one; sending links them and says who", async () => {
    const t = setup();
    t.type("hi @an");
    const list = screen.getByRole("listbox", { name: "People to mention" });
    expect(screen.getAllByRole("option").map((o) => o.querySelector(".mention-name")?.textContent)).toEqual(["Ann Lee"]);
    expect(t.box().getAttribute("aria-activedescendant")).toBe(screen.getByRole("option").id);
    expect(list).toBeTruthy();
    await t.enter();
    expect(t.box().value).toBe("hi Ann Lee ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    t.type("hi Ann Lee, lunch?");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", null, {
      msgtype: "m.text",
      body: "hi Ann Lee, lunch?",
      format: "org.matrix.custom.html",
      formatted_body: `<p>hi <a href="${mentionLink("@ann:hs")}">Ann Lee</a>, lunch?</p>`,
      "m.mentions": { user_ids: ["@ann:hs"] },
    });
  });

  it("moves through suggestions with the arrows, and a click picks one", () => {
    const t = setup();
    t.type("@");
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    fireEvent.keyDown(t.box(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(t.box(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.mouseDown(screen.getAllByRole("option")[1]);
    expect(t.box().value).toBe("Bob ");
  });

  it("Escape closes the suggestions only, not the reply, and they stay closed for that word", () => {
    const onCancelReply = vi.fn();
    const replyTo = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "q" }, sender: "@bob:hs", event_id: "$q", room_id: "!r" });
    const t = setup({ replyTo, onCancelReply });
    t.type("@b");
    // Handled (prevented), so a thread panel around it doesn't close either.
    expect(fireEvent.keyDown(t.box(), { key: "Escape" })).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onCancelReply).not.toHaveBeenCalled();
    t.type("@bo");
    expect(screen.queryByRole("listbox")).toBeNull();
    t.type("@bo @");
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("a name typed by hand isn't a mention, and a removed mention isn't sent", async () => {
    const t = setup();
    t.type("@bo");
    await t.enter();
    t.type("Ann Lee said hi");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenLastCalledWith("!r", null, { msgtype: "m.text", body: "Ann Lee said hi", "m.mentions": { user_ids: [] } });
  });

  it("Mention (from a person's details) inserts them at the caret", async () => {
    const t = setup();
    t.type("thanks");
    t.rerender({ mention: { userId: "@bob:hs", name: "Bob" } });
    expect(t.box().value).toBe("thanks Bob ");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", null, expect.objectContaining({ "m.mentions": { user_ids: ["@bob:hs"] } }));
  });

  const sent = (t: ReturnType<typeof setup>, i = 0) => vi.mocked(t.client.sendMessage).mock.calls[i][2] as unknown as Record<string, unknown>;
  const mine = (content: Record<string, unknown>) =>
    new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", ...content }, sender: ME, event_id: "$o", room_id: "!r" });

  it("an edit keeps the message's mentions by its own links, notifying only people newly mentioned", async () => {
    const t = setup();
    // Linked as "Anne" (her name then), though the room now calls her Ann Lee.
    t.rerender({
      editing: mine({
        body: "hi Anne",
        format: "org.matrix.custom.html",
        formatted_body: `hi <a href="${mentionLink("@ann:hs")}">Anne</a>`,
        "m.mentions": { user_ids: ["@ann:hs"] },
      }),
    });
    t.type("hi Anne and @b");
    await t.enter();
    t.type("hi Anne and Bob");
    await t.enter();
    const content = sent(t);
    expect(content["m.mentions"]).toEqual({ user_ids: ["@bob:hs"] });
    const now = content["m.new_content"] as Record<string, unknown>;
    expect(now["m.mentions"]).toEqual({ user_ids: ["@ann:hs", "@bob:hs"] });
    expect(now.formatted_body).toBe(`<p>hi <a href="${mentionLink("@ann:hs")}">Anne</a> and <a href="${mentionLink("@bob:hs")}">Bob</a></p>`);
  });

  it("an edit keeps a link the message had to someone it didn't notify, still without notifying them", async () => {
    const t = setup();
    const href = mentionLink("@bob:hs");
    t.rerender({ editing: mine({ body: "see Bob", format: "org.matrix.custom.html", formatted_body: `see <a href="${href}">Bob</a>`, "m.mentions": { user_ids: [] } }) });
    t.type("see Bob!");
    await t.enter();
    const content = sent(t);
    expect(content["m.mentions"]).toEqual({ user_ids: [] });
    const now = content["m.new_content"] as Record<string, unknown>;
    expect(now["m.mentions"]).toEqual({ user_ids: [] });
    expect(now.formatted_body).toBe(`<p>see <a href="${href}">Bob</a>!</p>`);
  });

  it("an edit keeps the link on the name that had it, though the name is also written plainly", async () => {
    const t = setup();
    const href = mentionLink("@bob:hs");
    t.rerender({
      editing: mine({ body: "Bob said hi to Bob", format: "org.matrix.custom.html", formatted_body: `Bob said hi to <a href="${href}">Bob</a>`, "m.mentions": { user_ids: ["@bob:hs"] } }),
    });
    t.type("Bob said hi to Bob!");
    await t.enter();
    const now = sent(t)["m.new_content"] as Record<string, unknown>;
    expect(now.formatted_body).toBe(`<p>Bob said hi to <a href="${href}">Bob</a>!</p>`);
  });

  it("an edit keeps a mention whose name is also in a link's address", async () => {
    const t = setup();
    const href = mentionLink("@bob:hs");
    const body = "[docs](https://example.org/Bob) Bob";
    t.rerender({
      editing: mine({ body, format: "org.matrix.custom.html", formatted_body: `<p><a href="https://example.org/Bob">docs</a> <a href="${href}">Bob</a></p>`, "m.mentions": { user_ids: ["@bob:hs"] } }),
    });
    t.type(body + "!");
    await t.enter();
    const now = sent(t)["m.new_content"] as Record<string, unknown>;
    expect(now.formatted_body).toBe(`<p><a href="https://example.org/Bob">docs</a> <a href="${href}">Bob</a>!</p>`);
    expect(now["m.mentions"]).toEqual({ user_ids: ["@bob:hs"] });
  });

  it("an edit that only adds a second link to the same person is still sent", async () => {
    const t = setup();
    const href = mentionLink("@bob:hs");
    t.rerender({ editing: mine({ body: "Bob and Bob", format: "org.matrix.custom.html", formatted_body: `<a href="${href}">Bob</a> and Bob`, "m.mentions": { user_ids: ["@bob:hs"] } }) });
    t.type("Bob and @bo");
    await t.enter();
    t.type("Bob and Bob");
    await t.enter();
    const now = sent(t)["m.new_content"] as Record<string, unknown>;
    expect(now.formatted_body).toBe(`<p><a href="${href}">Bob</a> and <a href="${href}">Bob</a></p>`);
  });

  it("an edit that only turns a name into a mention is still sent", async () => {
    const t = setup();
    t.rerender({ editing: mine({ body: "hi Bob" }) });
    t.type("hi @bo");
    await t.enter();
    expect(t.box().value).toBe("hi Bob ");
    await t.enter();
    expect(sent(t)["m.mentions"]).toEqual({ user_ids: ["@bob:hs"] });
  });

  it("an unchanged edit, mentions and all, sends nothing", async () => {
    const t = setup();
    t.rerender({
      editing: mine({ body: "hi Bob", format: "org.matrix.custom.html", formatted_body: `hi <a href="${mentionLink("@bob:hs")}">Bob</a>`, "m.mentions": { user_ids: ["@bob:hs"] } }),
    });
    await t.enter();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("the same name typed by hand elsewhere isn't the mention: deleting the picked one drops it", async () => {
    const t = setup();
    t.type("Bob said hi @bo");
    await t.enter();
    expect(t.box().value).toBe("Bob said hi Bob ");
    t.type("Bob said hi ");
    t.type("Bob said hi");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenLastCalledWith("!r", null, { msgtype: "m.text", body: "Bob said hi", "m.mentions": { user_ids: [] } });
  });

  it("deleting the picked name, where the same name is also typed by hand, drops the mention", async () => {
    const t = setup();
    t.type("@bo");
    await t.enter();
    t.type("Bob Bob");
    // Select the first "Bob " (the picked one) and delete it.
    t.box().setSelectionRange(0, 4);
    fireEvent.keyDown(t.box(), { key: "Backspace" });
    t.box().setSelectionRange(0, 0);
    fireEvent.change(t.box(), { target: { value: "Bob" } });
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenLastCalledWith("!r", null, { msgtype: "m.text", body: "Bob", "m.mentions": { user_ids: [] } });
  });

  it("clearing a mention and typing the name by hand doesn't bring it back", async () => {
    const t = setup();
    t.type("@bo");
    await t.enter();
    t.type("");
    t.type("Bob");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenLastCalledWith("!r", null, { msgtype: "m.text", body: "Bob", "m.mentions": { user_ids: [] } });
  });

  it("a mention moves with text typed before it", async () => {
    const t = setup();
    t.type("@bo");
    await t.enter();
    t.type("Hey Bob ");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenLastCalledWith("!r", null, expect.objectContaining({
      formatted_body: `<p>Hey <a href="${mentionLink("@bob:hs")}">Bob</a></p>`,
      "m.mentions": { user_ids: ["@bob:hs"] },
    }));
  });

  it("loads the room's members for suggestions, then suggests again", async () => {
    const t = setup();
    let loaded!: () => void;
    const late = member("@quiet:hs", "Quinn");
    (t.room as unknown as { loadMembersIfNeeded: () => Promise<void> }).loadMembersIfNeeded = vi.fn(
      () =>
        new Promise<void>((r) => {
          loaded = () => {
            MEMBERS.push(late);
            r();
          };
        }),
    );
    try {
      t.box().focus();
      t.type("@qu");
      expect(screen.queryByRole("listbox")).toBeNull();
      await act(async () => loaded());
      expect(screen.getAllByRole("option").map((o) => o.querySelector(".mention-name")?.textContent)).toEqual(["Quinn"]);
    } finally {
      MEMBERS.splice(MEMBERS.indexOf(late), 1);
    }
  });
});
