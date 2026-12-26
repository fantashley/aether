import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EventStatus, MatrixEvent, SyncState, type MatrixClient, type Room, type RoomMember } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Composer } from "./Composer";
import { forgetDrafts } from "./drafts";
import { trackFreshness } from "../matrix/freshness";
import { mentionLink } from "../matrix/mentions";
import { loadEmoji, recentEmoji, saveTone } from "../matrix/emoji";

const ME = "@me:hs";
const member = (userId: string, name: string) => ({ userId, name, rawDisplayName: name, getMxcAvatarUrl: () => null }) as unknown as RoomMember;
const MEMBERS = [member("@ann:hs", "Ann Lee"), member("@bob:hs", "Bob"), member(ME, "Me")];

afterEach(() => {
  cleanup();
  forgetDrafts();
});

function setup(opts: { replyTo?: MatrixEvent; onCancelReply?: () => void } = {}) {
  const client = {
    getUserId: () => ME,
    makeTxnId: () => "txn1",
    sendMessage: vi.fn(async () => ({ event_id: "$x" })),
    sendTyping: vi.fn(async () => ({})),
    cancelPendingEvent: vi.fn(),
    getCrypto: () => undefined,
    mxcUrlToHttp: () => null,
    setRoomTopic: vi.fn(async () => ({})),
    invite: vi.fn(async () => ({})),
    leave: vi.fn(async () => ({})),
  } as unknown as MatrixClient & Record<"setRoomTopic" | "invite" | "leave" | "sendMessage", ReturnType<typeof vi.fn>>;
  const room = {
    roomId: "!r",
    maySendMessage: () => true,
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
  let r = render(view());
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const enter = () => act(async () => void fireEvent.keyDown(box(), { key: "Enter" }));
  const show = () => void (r = render(view()));
  return { client, room, show, box, type, enter, rerender: (p: Parameters<typeof view>[0]) => r.rerender(view(p)) };
}

describe("before the app has caught up with the server (#223)", () => {
  function stale() {
    const t = setup();
    cleanup();
    const listeners = new Set<(...a: unknown[]) => void>();
    const sdk = t.client as unknown as { on: unknown; off: unknown };
    sdk.on = (_e: string, f: (...a: unknown[]) => void) => listeners.add(f);
    sdk.off = (_e: string, f: (...a: unknown[]) => void) => listeners.delete(f);
    trackFreshness(t.client);
    t.show();
    const emit = () => [...listeners].forEach((f) => f(SyncState.Syncing, null, {}));
    const caughtUp = () => act(async () => emit());
    return { ...t, emit, caughtUp };
  }

  it("keeps what's sent in the box, and sends it once caught up", async () => {
    const t = stale();
    t.type("hello");
    await t.enter();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(t.box().value).toBe("hello");
    expect(screen.getByRole("button", { name: "Sending once caught up" })).toBeTruthy();
    await t.caughtUp();
    expect(t.client.sendMessage).toHaveBeenCalledTimes(1);
    expect(t.box().value).toBe("");
  });

  it("doesn't send it as an edit of a message picked just as it catches up", async () => {
    const t = stale();
    t.type("hello");
    await t.enter();
    const original = new MatrixEvent({ type: "m.room.message", event_id: "$m", room_id: "!r", sender: ME, content: { msgtype: "m.text", body: "old" } });
    await act(async () => {
      t.rerender({ editing: original });
      t.emit();
    });
    expect(t.client.sendMessage).not.toHaveBeenCalled();
  });

  it("doesn't send it if it's changed meanwhile, or never asked to be sent", async () => {
    const t = stale();
    t.type("hello");
    await t.enter();
    t.type("hello wor");
    await t.caughtUp();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(t.box().value).toBe("hello wor");
  });
});

describe("a draft", () => {
  it("is still there when the room is opened again, once", () => {
    const t = setup();
    t.type("half a thou");
    cleanup();
    t.show();
    expect(t.box().value).toBe("half a thou");
    t.type("");
    cleanup();
    t.show();
    expect(t.box().value).toBe("");
  });
});

describe("an edit under way", () => {
  it("is back when that message is edited again, beside the draft set aside", () => {
    const original = new MatrixEvent({ type: "m.room.message", event_id: "$m", room_id: "!r", sender: ME, content: { msgtype: "m.text", body: "old" } });
    const t = setup();
    t.type("a draft");
    t.rerender({ editing: original });
    t.type("old, but better");
    cleanup();
    t.show();
    expect(t.box().value).toBe("a draft");
    t.rerender({ editing: original });
    expect(t.box().value).toBe("old, but better");
    t.rerender({ editing: null });
    expect(t.box().value).toBe("a draft");
    t.rerender({ editing: original });
    expect(t.box().value).toBe("old");
  });
});

describe("attaching a file", () => {
  it("keeps the message box focused when + is tapped, so the keyboard stays put as the file menu opens", () => {
    const t = setup();
    const attach = screen.getByRole("button", { name: "Attach" });
    // Not typing: nothing to keep.
    expect(fireEvent.pointerDown(attach)).toBe(true);
    t.box().focus();
    expect(fireEvent.pointerDown(attach)).toBe(false);
    expect(fireEvent.mouseDown(attach)).toBe(false);
    expect(document.activeElement).toBe(t.box());
  });

  it("opens a menu from +: tapped while typing, nothing in it takes focus, so the keyboard stays", () => {
    const t = setup();
    const attach = screen.getByRole("button", { name: "Attach" });
    t.box().focus();
    fireEvent.pointerDown(attach, { pointerType: "touch" });
    fireEvent.click(attach);
    const menu = screen.getByRole("menu", { name: "Attach" });
    expect(attach.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(t.box());
    const poll = within(menu).getByRole("menuitem", { name: "Poll" });
    expect(fireEvent.pointerDown(poll, { pointerType: "touch" })).toBe(false);
    expect(fireEvent.mouseDown(poll)).toBe(false);
    expect(document.activeElement).toBe(t.box());
  });

  it("from a mouse, focuses the menu's first item; Upload a file opens the file picker, Poll the poll dialog", () => {
    setup();
    const attach = screen.getByRole("button", { name: "Attach" });
    fireEvent.pointerDown(attach, { pointerType: "mouse" });
    fireEvent.click(attach);
    const upload = screen.getByRole("menuitem", { name: "Upload a file" });
    expect(document.activeElement).toBe(upload);
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const clicked = vi.spyOn(picker, "click").mockImplementation(() => {});
    fireEvent.click(upload);
    expect(clicked).toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(attach);
    fireEvent.click(screen.getByRole("menuitem", { name: "Poll" }));
    expect(screen.getByRole("dialog", { name: "Create a poll" })).toBeTruthy();
  });

  it("closes the menu when + is pressed again", () => {
    setup();
    const attach = screen.getByRole("button", { name: "Attach" });
    fireEvent.pointerDown(attach, { pointerType: "mouse" });
    fireEvent.click(attach);
    expect(screen.getByRole("menu", { name: "Attach" })).toBeTruthy();
    fireEvent.pointerDown(attach, { pointerType: "mouse" });
    fireEvent.click(attach);
    expect(screen.queryByRole("menu")).toBeNull();
    // A press anywhere else still closes it.
    fireEvent.pointerDown(attach, { pointerType: "mouse" });
    fireEvent.click(attach);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("pasting an image", () => {
  const png = (name = "image.png") => new File(["x"], name, { type: "image/png" });
  const paste = (box: HTMLElement, files: File[], text = "") => fireEvent.paste(box, { clipboardData: { files, getData: (t: string) => (t === "text/plain" ? text : "") } });
  const upload = (client: MatrixClient) => {
    const authedRequest = vi.fn(async () => ({ content_uri: "mxc://hs/up" }));
    Object.assign(client, { http: { authedRequest } });
    return authedRequest;
  };
  /** Once it has looked at the files. */
  const send = async () => {
    await vi.waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBeNull());
    await act(async () => void fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Send" })));
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull());
  };

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows it and sends it only once confirmed, keeping the text typed", async () => {
    const t = setup();
    const request = upload(t.client);
    t.type("draft");
    expect(paste(t.box(), [png()])).toBe(false);
    expect(screen.getByRole("dialog", { name: "Send this image?" })).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
    await send();
    expect(t.client.sendMessage).toHaveBeenCalledTimes(1);
    expect(t.client.sendMessage).toHaveBeenCalledWith("!r", null, expect.objectContaining({ msgtype: "m.image", body: "image.png", url: "mxc://hs/up" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(t.box().value).toBe("draft");
  });

  describe("a photo that says where it was taken", () => {
    const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const plain = [0xff, 0xd8, 0xff, 0xc0, 0, 3, 8, 0xff, 0xda, 0, 2, 7, 0xff, 0xd9];
    const located = [0xff, 0xd8, 0xff, 0xfe, 0, 8, ...text("SECRET"), ...plain.slice(2)];
    const photo = () => new File([new Uint8Array(located)], "photo.jpg", { type: "image/jpeg" });
    const pick = (file: File) => act(async () => void fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } }));
    const sent = async (request: ReturnType<typeof upload>) => {
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      const file = (request.mock.calls as unknown as [string, string, object, File][])[0][3];
      return [...new Uint8Array(await file.arrayBuffer())];
    };

    it("is sent without that, pasted or picked", async () => {
      const t = setup();
      const pasted = upload(t.client);
      paste(t.box(), [photo()]);
      await send();
      expect(await sent(pasted)).toEqual(plain);
      const picked = upload(t.client);
      await pick(photo());
      expect(await sent(picked)).toEqual(plain);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("can be sent as it is", async () => {
      const t = setup();
      const request = upload(t.client);
      paste(t.box(), [photo()]);
      fireEvent.click(await screen.findByRole("checkbox", { name: /Remove photo details/ }));
      await send();
      expect(await sent(request)).toEqual(located);
    });

    it("asks before removing a clip from a picked JPEG and can send either version", async () => {
      const t = setup();
      const motion = [...located, 0, 0, 0, 12, ...text("ftypisom")];
      for (const original of [false, true]) {
        const request = upload(t.client);
        await pick(new File([new Uint8Array(motion)], "motion.jpg", { type: "image/jpeg" }));
        const strip = await screen.findByRole("checkbox", { name: /video/i });
        expect(request).not.toHaveBeenCalled();
        if (original) fireEvent.click(strip);
        await send();
        expect(await sent(request)).toEqual(original ? motion : plain);
      }
    });

    it("asks first about a kind it can't be taken out of, even picked", async () => {
      const t = setup();
      const request = upload(t.client);
      await pick(new File(["x"], "clip.mov", { type: "video/quicktime" }));
      expect((await screen.findByRole("note")).textContent).toMatch(/can't remove/);
      expect(request).not.toHaveBeenCalled();
    });
  });

  it("sends nothing when canceled", () => {
    const t = setup();
    const request = upload(t.client);
    paste(t.box(), [png()]);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("leaves text to the browser, even with a picture of it alongside", () => {
    const t = setup();
    expect(paste(t.box(), [], "hello")).toBe(true);
    expect(paste(t.box(), [png()], "a\tb")).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("takes files copied in a file manager, whose text is only their names", () => {
    const t = setup();
    expect(paste(t.box(), [png("a.png"), png("b.png")], "a.png\nb.png")).toBe(false);
    expect(screen.getByRole("dialog", { name: "Send these 2 images?" })).toBeTruthy();
  });

  it("takes them by path too, as Linux file managers give them", () => {
    const t = setup();
    expect(paste(t.box(), [png("my a.png"), png("b.png")], "file:///home/me/my%20a.png\n/home/me/b.png")).toBe(false);
    expect(paste(t.box(), [png()], "https://example.org/image.png")).toBe(true);
  });

  it("never makes a blob URL of an SVG, whose scripts would have Aether's origin", () => {
    const t = setup();
    for (const type of ["image/svg+xml", "Image/SVG+XML; charset=utf-8"]) {
      paste(t.box(), [new File(["<svg/>"], "drawing.svg", { type })]);
      expect(within(screen.getByRole("dialog")).getByText("drawing.svg")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    }
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("takes the format Aether shows when the clipboard has several", async () => {
    setup();
    await pasteFromMenu(async () => [{ types: ["image/svg+xml", "image/png"], getType: async (type: string) => new Blob(["x"], { type }) }]);
    expect(screen.getByAltText("image.png")).toBeTruthy();
  });

  it("drops a clipboard read that finishes once an edit has begun", async () => {
    const t = setup();
    let finish!: (items: unknown) => void;
    await pasteFromMenu(() => new Promise((resolve) => (finish = resolve)));
    t.rerender({ editing: new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: ME, event_id: "$e", room_id: "!r" }) });
    await act(async () => finish([{ types: ["image/png"], getType: async (type: string) => new Blob(["x"], { type }) }]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops a slow clipboard read once something else was pasted", async () => {
    const t = setup();
    let finish!: (items: unknown) => void;
    await pasteFromMenu(() => new Promise((resolve) => (finish = resolve)));
    paste(t.box(), [png("newer.png")]);
    await act(async () => finish([{ types: ["image/png"], getType: async (type: string) => new Blob(["x"], { type }) }]));
    expect(screen.getByAltText("newer.png")).toBeTruthy();
    expect(screen.queryByAltText("image.png")).toBeNull();
  });

  it("after a failed upload, sends again only what wasn't sent", async () => {
    const t = setup();
    const request = upload(t.client);
    request.mockResolvedValueOnce({ content_uri: "mxc://hs/a" }).mockRejectedValueOnce(new Error("offline"));
    paste(t.box(), [png("a.png"), png("b.png")]);
    await send();
    expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toMatch(/b\.png: offline/);
    await send();
    expect(t.client.sendMessage.mock.calls.map((c) => c[2].body)).toEqual(["a.png", "b.png"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("won't mix a file into an edit", () => {
    const t = setup();
    t.rerender({ editing: new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: ME, event_id: "$e", room_id: "!r" }) });
    expect(paste(t.box(), [png()])).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/edit/);
  });

  async function pasteFromMenu(read: () => Promise<unknown>) {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { read } });
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Paste image" })));
  }

  it("pastes from the + menu, for phones that don't offer it in the text box", async () => {
    setup();
    await pasteFromMenu(async () => [{ types: ["text/html", "image/png"], getType: async (type: string) => new Blob(["x"], { type }) }]);
    expect(screen.getByRole("dialog", { name: "Send this image?" })).toBeTruthy();
    expect(screen.getByAltText("image.png")).toBeTruthy();
  });

  it("says so when there's no image, or the clipboard can't be read", async () => {
    setup();
    await pasteFromMenu(async () => [{ types: ["text/plain"] }]);
    expect(screen.getByRole("alert").textContent).toMatch(/no image/);
    await pasteFromMenu(async () => Promise.reject(new Error("denied")));
    expect(screen.getByRole("alert").textContent).toMatch(/Couldn't read the clipboard/);
  });

  it("isn't in the menu where the browser can't read the clipboard", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    expect(screen.queryByRole("menuitem", { name: "Paste image" })).toBeNull();
  });
});

describe("typing an emoji by name", () => {
  /** Type `value`, and wait for the emoji to load. */
  const typed = async (t: ReturnType<typeof setup>, value: string) => {
    t.box().focus();
    t.type(value);
    await act(async () => void (await loadEmoji()));
  };
  beforeEach(() => localStorage.clear());

  it("suggests emoji after :, Enter picks one, and only then does Enter send", async () => {
    const t = setup();
    await typed(t, "nice :tad");
    expect(within(screen.getByRole("listbox", { name: "Emoji" })).getAllByRole("option")[0].textContent).toContain(":tada:");
    expect(t.box().getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[0].id);
    await t.enter();
    expect(t.box().value).toBe("nice 🎉 ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(t.client.sendMessage).not.toHaveBeenCalled();
    expect(recentEmoji()[0]).toBe("🎉");
    await t.enter();
    expect(t.client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("uses the saved skin tone, and arrows choose another", async () => {
    saveTone(5);
    const t = setup();
    await typed(t, ":wave");
    fireEvent.keyDown(t.box(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(t.box(), { key: "ArrowUp" });
    fireEvent.keyDown(t.box(), { key: "Tab" });
    expect(t.box().value).toBe("👋🏿 ");
  });

  it("puts the emoji in when a full :shortcode: is closed", async () => {
    const t = setup();
    await typed(t, "yay :tada");
    t.type("yay :tada:");
    expect(t.box().value).toBe("yay 🎉");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("does so too when it's closed before the emoji have loaded, unless more was typed", async () => {
    const t = setup();
    t.box().focus();
    t.type(":tada");
    t.type(":tada:");
    expect(t.box().value).toBe(":tada:");
    await act(async () => void (await loadEmoji()));
    expect(t.box().value).toBe("🎉");
    cleanup();
    const u = setup();
    u.box().focus();
    u.type(":tada");
    u.type(":tada:");
    u.type(":tada: x");
    await act(async () => void (await loadEmoji()));
    expect(u.box().value).toBe(":tada: x");
  });

  it("leaves inline code as typed", async () => {
    const t = setup();
    await typed(t, "`echo :tada");
    for (const next of ["`echo :tada:", "`echo :tada:`"]) t.type(next);
    expect(t.box().value).toBe("`echo :tada:`");
  });

  it("Escape dismisses them for that word", async () => {
    const t = setup();
    await typed(t, ":tad");
    fireEvent.keyDown(t.box(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    t.type(":tada");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps a mention before it", async () => {
    const t = setup();
    t.type("@an");
    await t.enter();
    await typed(t, "Ann Lee :tada");
    t.type("Ann Lee :tada:");
    await t.enter();
    expect(t.client.sendMessage.mock.calls[0][2]).toMatchObject({ body: "Ann Lee 🎉", "m.mentions": { user_ids: ["@ann:hs"] } });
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

describe("commands with people picked from the list", () => {
  const sent = (t: ReturnType<typeof setup>) => t.client.sendMessage.mock.calls.at(-1)?.[2];

  it("doesn't run a command that's really someone's name at the start", async () => {
    const t = setup();
    t.rerender({ mention: { userId: "@odd:hs", name: "/topic" } });
    expect(t.box().value).toBe("/topic ");
    t.type("/topic hello");
    await t.enter();
    expect(t.client.setRoomTopic).not.toHaveBeenCalled();
    expect(sent(t)).toMatchObject({ body: "/topic hello", "m.mentions": { user_ids: ["@odd:hs"] } });
  });

  it("links and notifies them in /spoiler and /plain, keeping the spoiler out of the plain body", async () => {
    const t = setup();
    t.type("/spoiler @bo");
    await t.enter();
    t.type("/spoiler Bob did it");
    await t.enter();
    expect(sent(t)).toEqual({
      msgtype: "m.text",
      body: "[Spoiler]",
      format: "org.matrix.custom.html",
      formatted_body: `<span data-mx-spoiler><a href="${mentionLink("@bob:hs")}">Bob</a> did it</span>`,
      "m.mentions": { user_ids: ["@bob:hs"] },
    });
    t.type("/plain @an");
    await t.enter();
    t.type("/plain Ann Lee *as is*");
    await t.enter();
    expect(sent(t)).toEqual({
      msgtype: "m.text",
      body: "Ann Lee *as is*",
      format: "org.matrix.custom.html",
      formatted_body: `<a href="${mentionLink("@ann:hs")}">Ann Lee</a> *as is*`,
      "m.mentions": { user_ids: ["@ann:hs"] },
    });
  });

  it("invites the person picked, not whoever their name looks like", async () => {
    const t = setup();
    t.type("/invite @bo");
    await t.enter();
    expect(t.box().value).toBe("/invite Bob ");
    await t.enter();
    expect(t.client.invite).toHaveBeenCalledWith("!r", "@bob:hs");
  });

  it("invites the person picked even if their name looks like an address and ends in a space", async () => {
    const t = setup();
    t.type("/invite ");
    t.rerender({ mention: { userId: "@real:hs", name: "@other:hs " } });
    expect(t.box().value).toBe("/invite @other:hs  ");
    await t.enter();
    expect(t.client.invite).toHaveBeenCalledWith("!r", "@real:hs");
    expect(t.client.invite).not.toHaveBeenCalledWith("!r", "@other:hs");
  });

  it("runs one action at a time, and keeps a new draft written while it ran", async () => {
    const t = setup();
    let finish!: () => void;
    t.client.setRoomTopic.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    t.type("/topic Plans");
    await t.enter();
    await t.enter();
    expect(t.client.setRoomTopic).toHaveBeenCalledTimes(1);
    t.type("a new draft");
    await act(async () => finish());
    expect(t.box().value).toBe("a new draft");
  });

  it("runs a command typed in capitals", async () => {
    setup();
    const t = { box: () => screen.getByRole("textbox") as HTMLTextAreaElement };
    fireEvent.change(t.box(), { target: { value: "/LEAVE" } });
    await act(async () => void fireEvent.keyDown(t.box(), { key: "Enter" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

