import { describe, expect, it, vi } from "vitest";
import { EventStatus, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import { canForward, forwardContent, forwardTo } from "./forward";

function ev(type: string, content: Record<string, unknown>, opts: { redacted?: boolean; state?: boolean; undecryptable?: boolean } = {}) {
  return {
    getType: () => type,
    getWireContent: () => content,
    getContent: () => content,
    isRedacted: () => !!opts.redacted,
    isState: () => !!opts.state,
    isDecryptionFailure: () => !!opts.undecryptable,
  } as unknown as MatrixEvent;
}

describe("forwarding", () => {
  it("forwards messages and stickers, nothing else", () => {
    expect(canForward(ev("m.room.message", { msgtype: "m.text", body: "hi" }))).toBe(true);
    expect(canForward(ev("m.sticker", { body: "s", url: "mxc://a/b" }))).toBe(true);
    expect(canForward(ev("m.room.message", { msgtype: "m.text", body: "hi" }, { redacted: true }))).toBe(false);
    expect(canForward(ev("m.room.message", {}, { undecryptable: true }))).toBe(false);
    expect(canForward(ev("m.room.topic", { topic: "t" }, { state: true }))).toBe(false);
    expect(canForward(ev("m.reaction", {}))).toBe(false);
  });

  it("drops replies, threads and edit wrappers, keeping text, formatting and files", () => {
    const content = {
      msgtype: "m.image",
      body: "cat.png",
      format: "org.matrix.custom.html",
      formatted_body: "<b>cat</b>",
      file: { url: "mxc://a/b", key: {} },
      "m.relates_to": { rel_type: "m.thread", event_id: "$t", "m.in_reply_to": { event_id: "$r" } },
      "m.new_content": { body: "x" },
    };
    expect(forwardContent(ev("m.room.message", content))).toEqual({
      msgtype: "m.image",
      body: "cat.png",
      format: "org.matrix.custom.html",
      formatted_body: "<b>cat</b>",
      file: { url: "mxc://a/b", key: {} },
    });
  });

  it("leaves out a reply's fallback quote, plain and HTML, but keeps an ordinary message's quote", () => {
    const reply = ev("m.room.message", {
      msgtype: "m.text",
      body: "> <@alice:hs> private text\n> more\n\nOK",
      format: "org.matrix.custom.html",
      formatted_body: '<mx-reply><blockquote><a href="https://matrix.to/#/!r/$e">In reply to</a> private text</blockquote></mx-reply>OK',
      "m.relates_to": { "m.in_reply_to": { event_id: "$e" } },
    });
    const copy = forwardContent(reply);
    expect(copy.body).toBe("OK");
    expect(copy.formatted_body).toBe("OK");
    const emote = ev("m.room.message", {
      msgtype: "m.text",
      body: "> * <@alice:hs> private action\n\nOK",
      "m.relates_to": { "m.in_reply_to": { event_id: "$e" } },
    });
    expect(forwardContent(emote).body).toBe("OK");
    const quote = ev("m.room.message", { msgtype: "m.text", body: "> <@bob:hs> said this\n\nagreed", format: "org.matrix.custom.html", formatted_body: "<blockquote>said this</blockquote>agreed" });
    expect(forwardContent(quote)).toMatchObject({ body: "> <@bob:hs> said this\n\nagreed", formatted_body: "<blockquote>said this</blockquote>agreed" });
  });

  function fakeClient(send: () => Promise<unknown>) {
    const cancelPendingEvent = vi.fn();
    const echo = { status: EventStatus.NOT_SENT };
    const client = {
      makeTxnId: () => "txn1",
      sendEvent: vi.fn(send),
      getRoom: () => ({ getEventForTxnId: (t: string) => (t === "txn1" ? echo : undefined) }),
      cancelPendingEvent,
    } as unknown as MatrixClient & { sendEvent: ReturnType<typeof vi.fn> };
    return { client, cancelPendingEvent, echo };
  }

  it("sends the copy to the chosen room with the original's type", async () => {
    const { client } = fakeClient(async () => ({ event_id: "$new" }));
    await forwardTo(client, "!dest", ev("m.sticker", { body: "s", url: "mxc://a/b", "m.relates_to": { event_id: "$x" } }));
    expect(client.sendEvent).toHaveBeenCalledWith("!dest", "m.sticker", { body: "s", url: "mxc://a/b" }, "txn1");
  });

  it("takes back a failed copy, so a retry leaves only one", async () => {
    const { client, cancelPendingEvent, echo } = fakeClient(async () => {
      throw new Error("network");
    });
    await expect(forwardTo(client, "!dest", ev("m.room.message", { msgtype: "m.text", body: "hi" }))).rejects.toThrow("network");
    expect(cancelPendingEvent).toHaveBeenCalledWith(echo);
  });

  it("won't send a message deleted since the picker opened", async () => {
    const { client } = fakeClient(async () => ({}));
    await expect(forwardTo(client, "!dest", ev("m.room.message", { msgtype: "m.text", body: "hi" }, { redacted: true }))).rejects.toThrow();
    expect(client.sendEvent).not.toHaveBeenCalled();
  });
});
