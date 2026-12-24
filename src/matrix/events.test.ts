import { describe, expect, it } from "vitest";
import { EventStatus, MatrixEvent, type Room } from "matrix-js-sdk";
import {
  canEdit,
  describeState,
  failedEdits,
  editContent,
  editableBody,
  formattedHtml,
  hasEmoticons,
  previewText,
  quotedReplyId,
  replyTargetId,
  stripReplyFallback,
  text,
  timelineKind,
  memberColorSlot,
  colorSlot,
} from "./events";

/** A room stub with no members: names fall back to user IDs. */
const room = { getMember: () => null } as unknown as Room;

function message(content: Record<string, unknown>, type = "m.room.message") {
  return new MatrixEvent({ type, content, sender: "@alice:example.org", event_id: "$e", room_id: "!r:example.org" });
}

describe("text", () => {
  it("returns strings and falls back for anything else", () => {
    expect(text("hi")).toBe("hi");
    expect(text(42, "x")).toBe("x");
    // An object whose toString is broken would throw if coerced.
    expect(text({ toString: null }, "safe")).toBe("safe");
  });
});

describe("stripReplyFallback", () => {
  const fallback = "> <@bob:example.org> original\n> more\n\nmy reply";

  it("strips the reply fallback from replies", () => {
    expect(stripReplyFallback(fallback, true)).toBe("my reply");
  });

  it("leaves non-replies alone, quotes included", () => {
    expect(stripReplyFallback(fallback, false)).toBe(fallback);
    expect(stripReplyFallback("> important", false)).toBe("> important");
  });

  it("leaves a reply's own quote alone when it isn't a fallback", () => {
    expect(stripReplyFallback("> just a quote\nok", true)).toBe("> just a quote\nok");
  });
});

describe("formattedHtml", () => {
  const html = (formatted_body: string) => formattedHtml({ format: "org.matrix.custom.html", formatted_body, body: "" });

  it("returns null for plain messages and non-string bodies", () => {
    expect(formattedHtml({ body: "hi" })).toBeNull();
    expect(formattedHtml({ format: "org.matrix.custom.html", formatted_body: { evil: true } })).toBeNull();
  });

  it("leaves a place for a custom emoticon, with its description, else its shortcode", () => {
    const place = '<span data-mxc="mxc://hs/cat">';
    expect(html('I love <img data-mx-emoticon src="mxc://hs/cat" alt=":blobcat:" title="blobcat" height="32"> a lot')).toBe(`I love ${place}<span>:blobcat:</span></span> a lot`);
    expect(html('<p><img data-mx-emoticon src="mxc://hs/cat" title="blobcat"></p>')).toBe(`<p>${place}<span>blobcat</span></span></p>`);
    expect(html('<img data-mx-emoticon src="mxc://hs/cat">')).toBe(`${place}<span>emoticon</span></span>`);
    // Only the server's own media, and only a place Aether made itself.
    for (const src of ["mxc://user@hs/cat", "mxc://hs%2fextra/cat", "https://e/x.png", "mxc://hs/a/../b", "mxc://hs", "javascript:x"]) expect(html(`<img data-mx-emoticon src="${src}" alt=":a:">`)).toBe(":a:");
    expect(html('<span data-mxc="mxc://hs/cat">x</span>')).toBe("<span>x</span>");
    const has = (formatted_body: string, format = "org.matrix.custom.html") => hasEmoticons({ format, formatted_body, body: "" });
    expect(has('<img data-mx-emoticon src="mxc://[::1]:8448/cat">')).toBe(true);
    expect(has('<img data-mx-emoticon src="https://e/cat">')).toBe(false);
    expect(has("data-mx-emoticon &lt;span data-mxc=")).toBe(false);
    expect(has('<img data-mx-emoticon src="mxc://hs/cat">', "other")).toBe(false);
    expect(html('one <img src="mxc://hs/x"> two')).toBe("one  two");
  });

  it("takes an image's description as text only, never as HTML", () => {
    const out = html('<b>x</b><img src="mxc://hs/x" alt="<img src=y onerror=alert(1)><a href=&quot;https://e&quot;>z</a>">')!;
    const box = document.createElement("div");
    box.innerHTML = out;
    expect([...box.querySelectorAll("*")].map((e) => e.tagName)).toEqual(["B"]);
    expect(box.textContent).toContain("onerror");
  });

  it("shows a message with an image otherwise as it would without: names in it stand in for nothing, code keeps its lines", () => {
    expect(html('<img name="querySelectorAll" alt=":a:"> <form name="body">b</form><img name="createElement" title=":c:">')).toBe(":a: b:c:");
    const code = "<pre>\n\n\none\n</pre>";
    expect(html(`${code}<img alt=":cat:">`)).toBe(`${html(code)}:cat:`);
  });

  it("removes scripts, event handlers and dangerous URLs", () => {
    const out = html(
      `<b onclick="alert(1)">ok</b><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)" onmouseover="alert(1)">x</a><iframe src="https://e"></iframe>`,
    )!;
    // Allowed tags stay, but lose their event handlers.
    expect(out).toContain("<b>ok</b>");
    expect(out).toContain("<a ");
    expect(out).not.toMatch(/script|onclick|onerror|onmouseover|javascript:|iframe|<img/i);
  });

  it("opens links in a new tab without a referrer", () => {
    const out = html(`<a href="https://example.org">x</a>`)!;
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noreferrer noopener"');
  });

  it("drops the reply fallback block", () => {
    expect(html(`<mx-reply><blockquote>old</blockquote></mx-reply>new`)).toBe("new");
  });
});

describe("replyTargetId", () => {
  it("reads a string event id only", () => {
    expect(replyTargetId(message({ body: "", "m.relates_to": { "m.in_reply_to": { event_id: "$x" } } }))).toBe("$x");
    expect(replyTargetId(message({ body: "", "m.relates_to": { "m.in_reply_to": { event_id: 7 } } }))).toBeUndefined();
    expect(replyTargetId(message({ body: "" }))).toBeUndefined();
  });
});

describe("previewText", () => {
  it("summarizes media and text", () => {
    expect(previewText(message({ msgtype: "m.image", body: "a.png" }))).toBe("Image");
    expect(previewText(message({ msgtype: "m.file", body: "a.pdf" }))).toBe("File: a.pdf");
    expect(previewText(message({ msgtype: "m.text", body: "line one\nline two" }))).toBe("line one");
  });

  it("survives malformed bodies", () => {
    expect(previewText(message({ msgtype: "m.text", body: { toString: null } }))).toBe("");
    expect(previewText(message({ msgtype: "m.file", body: { toString: null } }))).toBe("File: ");
  });

  it("keeps quotes in messages that aren't replies", () => {
    expect(previewText(message({ msgtype: "m.text", body: "> important" }))).toBe("> important");
  });
});

describe("timelineKind", () => {
  it("hides edits and unknown events", () => {
    expect(timelineKind(message({ body: "hi" }))).toBe("message");
    expect(timelineKind(message({ body: "* hi", "m.relates_to": { rel_type: "m.replace", event_id: "$x" } }))).toBe("hidden");
    expect(timelineKind(message({}, "m.room.power_levels"))).toBe("hidden");
  });
});

describe("describeState", () => {
  function state(type: string, content: Record<string, unknown>, prev: Record<string, unknown> = {}, stateKey = "") {
    return new MatrixEvent({
      type,
      content,
      state_key: stateKey,
      sender: "@alice:example.org",
      event_id: "$s",
      room_id: "!r:example.org",
      unsigned: { prev_content: prev },
    });
  }

  it("describes common changes", () => {
    expect(describeState(room, state("m.room.name", { name: "Lounge" }))).toBe("@alice:example.org renamed the room to “Lounge”");
    expect(describeState(room, state("m.room.member", { membership: "join", displayname: "Bob" }, {}, "@bob:example.org"))).toBe(
      "Bob joined",
    );
  });

  it("doesn't throw on malformed names", () => {
    const evil = { toString: null };
    expect(describeState(room, state("m.room.name", { name: evil }))).toBe("@alice:example.org removed the room name");
    expect(
      describeState(room, state("m.room.member", { membership: "join", displayname: evil }, {}, "@bob:example.org")),
    ).toBe("@bob:example.org joined");
  });
});

describe("editing", () => {
  const ME = "@alice:example.org";

  it("lets you edit only your own sent text messages", () => {
    expect(canEdit(message({ msgtype: "m.text", body: "hi" }), ME)).toBe(true);
    expect(canEdit(message({ msgtype: "m.emote", body: "waves" }), ME)).toBe(true);
    expect(canEdit(message({ msgtype: "m.text", body: "hi" }), "@bob:example.org")).toBe(false);
    expect(canEdit(message({ msgtype: "m.text", body: "hi" }), null)).toBe(false);
    expect(canEdit(message({ msgtype: "m.image", body: "a.png", url: "mxc://a/b" }), ME)).toBe(false);
    expect(canEdit(message({ body: "x" }, "m.sticker"), ME)).toBe(false);
    const edit = message({ msgtype: "m.text", body: "* hi", "m.relates_to": { rel_type: "m.replace", event_id: "$x" } });
    expect(canEdit(edit, ME)).toBe(false);
    const local = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: ME, event_id: "~local", room_id: "!r" });
    expect(canEdit(local, ME)).toBe(false);
  });

  it("edits the text as shown, without a reply's quote", () => {
    const reply = message({
      msgtype: "m.text",
      body: "> <@bob:example.org> question\n\nanswer",
      "m.relates_to": { "m.in_reply_to": { event_id: "$q" } },
    });
    expect(editableBody(reply)).toBe("answer");
  });

  it("previews a reply's own text, not a long quote of another message", () => {
    const reply = message({
      msgtype: "m.text",
      body: `> <@bob:example.org> ${"a long question ".repeat(40)}\n\nanswer`,
      "m.relates_to": { "m.in_reply_to": { event_id: "$q" } },
    });
    expect(previewText(reply)).toBe("answer");
  });

  it("never previews a spoiler's hidden text", () => {
    const spoiler = message({
      msgtype: "m.text",
      body: "the butler did it",
      format: "org.matrix.custom.html",
      formatted_body: 'the <span data-mx-spoiler="ending">butler did it</span>',
    });
    expect(previewText(spoiler)).toBe("Message with a spoiler");
  });

  it("makes an m.replace with new content and a fallback", () => {
    const original = message({ msgtype: "m.emote", body: "waves" });
    expect(editContent(original, "waves back")).toEqual({
      msgtype: "m.emote",
      body: "* waves back",
      "m.new_content": { msgtype: "m.emote", body: "waves back" },
      "m.relates_to": { rel_type: "m.replace", event_id: "$e" },
    });
  });

  it("carries formatted HTML in the edit and its fallback", () => {
    const original = message({ msgtype: "m.text", body: "x" });
    expect(editContent(original, "`y`", "<p><code>y</code></p>")).toEqual({
      msgtype: "m.text",
      body: "* `y`",
      format: "org.matrix.custom.html",
      formatted_body: "* <p><code>y</code></p>",
      "m.new_content": { msgtype: "m.text", body: "`y`", format: "org.matrix.custom.html", formatted_body: "<p><code>y</code></p>" },
      "m.relates_to": { rel_type: "m.replace", event_id: "$e" },
    });
  });
});

describe("failed edits", () => {
  const edit = (target: string, status: EventStatus | null) => {
    const e = message({ msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace", event_id: target } });
    e.setStatus(status);
    return e;
  };
  const roomOf = (events: MatrixEvent[]) =>
    ({ getLiveTimeline: () => ({ getEvents: () => events }), eventShouldLiveIn: () => ({ shouldLiveInRoom: true, shouldLiveInThread: false }) }) as unknown as Room;
  const target = message({ msgtype: "m.text", body: "hi" });

  it("retries only this message's newest edit, if it failed", () => {
    const a = edit("$e", EventStatus.NOT_SENT);
    const other = edit("$other", EventStatus.NOT_SENT);
    const plain = message({ msgtype: "m.text", body: "hi" });
    plain.setStatus(EventStatus.NOT_SENT);
    expect(failedEdits(roomOf([a, other, plain]), target)).toEqual({ retry: a, stale: [] });
    const b = edit("$e", EventStatus.NOT_SENT);
    expect(failedEdits(roomOf([a, b]), target)).toEqual({ retry: b, stale: [a] });
  });

  it("calls a failure obsolete once any later edit exists", () => {
    const a = edit("$e", EventStatus.NOT_SENT);
    for (const later of [edit("$e", null), edit("$e", EventStatus.SENDING)]) {
      expect(failedEdits(roomOf([a, later]), target)).toEqual({ retry: null, stale: [a] });
    }
    // Someone else's m.replace against the message isn't an edit of it.
    const theirs = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "* hijack", "m.relates_to": { rel_type: "m.replace", event_id: "$e" } },
      sender: "@mallory:example.org",
      event_id: "$m",
      room_id: "!r:example.org",
    });
    expect(failedEdits(roomOf([a, theirs]), target)).toEqual({ retry: a, stale: [] });
    const canceled = edit("$e", EventStatus.CANCELLED);
    expect(failedEdits(roomOf([a, canceled]), target)).toEqual({ retry: a, stale: [] });
  });
});

describe("member colors", () => {
  const room = (members: number) =>
    ({ getJoinedMemberCount: () => members, getInvitedMemberCount: () => 0 }) as unknown as import("matrix-js-sdk").Room;
  // Two IDs that hash to the same color, and one that doesn't.
  const ids = Array.from({ length: 50 }, (_, i) => `@user${i}:hs`);
  const me = ids[0];
  const clash = ids.find((id) => id !== me && colorSlot(id) === colorSlot(me))!;
  const other = ids.find((id) => colorSlot(id) !== colorSlot(me))!;

  it("gives the other person in a 1:1 a different color from yours", () => {
    expect(memberColorSlot(room(2), clash, me)).not.toBe(colorSlot(me));
    expect(memberColorSlot(room(2), clash, me)).toBeGreaterThanOrEqual(1);
    expect(memberColorSlot(room(2), clash, me)).toBeLessThanOrEqual(6);
    expect(memberColorSlot(room(2), me, me)).toBe(colorSlot(me));
    expect(memberColorSlot(room(2), other, me)).toBe(colorSlot(other));
  });

  it("keeps everyone's usual color in larger rooms", () => {
    expect(memberColorSlot(room(3), clash, me)).toBe(colorSlot(clash));
  });
});

describe("quotedReplyId", () => {
  const reply = (rel: Record<string, unknown>) => message({ msgtype: "m.text", body: "x", "m.relates_to": rel });
  it("skips a thread reply's fallback pointer when threads are shown", () => {
    const fallback = reply({ rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$prev" } });
    expect(quotedReplyId(fallback, true)).toBeUndefined();
    expect(quotedReplyId(fallback, false)).toBe("$prev");
  });
  it("keeps a real reply inside a thread, and a plain reply", () => {
    expect(quotedReplyId(reply({ rel_type: "m.thread", event_id: "$root", is_falling_back: false, "m.in_reply_to": { event_id: "$x" } }), true)).toBe("$x");
    expect(quotedReplyId(reply({ "m.in_reply_to": { event_id: "$y" } }), true)).toBe("$y");
  });
});

describe("failed edits of a thread reply", () => {
  it("are looked for in the thread's timeline", () => {
    const original = new MatrixEvent({
      type: "m.room.message",
      content: { msgtype: "m.text", body: "hi", "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true } },
      sender: "@alice:example.org",
      event_id: "$e",
      room_id: "!r:example.org",
    });
    const failed = message({ msgtype: "m.text", body: "* x", "m.relates_to": { rel_type: "m.replace", event_id: "$e" } });
    failed.setStatus(EventStatus.NOT_SENT);
    const room = {
      getLiveTimeline: () => ({ getEvents: () => [] }),
      eventShouldLiveIn: () => ({ shouldLiveInRoom: false, shouldLiveInThread: true, threadId: "$root" }),
      getThread: (id: string) => (id === "$root" ? { liveTimeline: { getEvents: () => [failed] } } : null),
    } as unknown as Room;
    expect(failedEdits(room, original)).toEqual({ retry: failed, stale: [] });
  });
});

describe("spoilers", () => {
  it("marks a spoiler, with or without a reason, ready to be revealed", () => {
    const html = formattedHtml({
      format: "org.matrix.custom.html",
      formatted_body: 'a <span data-mx-spoiler="plot">twist</span> and <span data-mx-spoiler>ending</span> <span>plain</span>',
    })!;
    const box = document.createElement("div");
    box.innerHTML = html;
    const [withReason, bare, plain] = box.querySelectorAll("span");
    expect(withReason.className).toBe("spoiler");
    expect(withReason.getAttribute("data-mx-spoiler")).toBe("plot");
    expect(withReason.getAttribute("aria-label")).toBe("Spoiler: plot. Show it");
    expect(withReason.getAttribute("tabindex")).toBe("0");
    expect(bare.getAttribute("aria-label")).toBe("Spoiler. Show it");
    expect(plain.className).toBe("");
  });

  it("treats a spoiler inside another as part of it, so its reason doesn't show early", () => {
    const html = formattedHtml({
      format: "org.matrix.custom.html",
      formatted_body: '<span data-mx-spoiler=""><span data-mx-spoiler="the murderer is Alice">details</span></span>',
    })!;
    const box = document.createElement("div");
    box.innerHTML = html;
    expect(box.querySelectorAll(".spoiler")).toHaveLength(1);
    expect(box.innerHTML).not.toContain("Alice");
  });

  it("keeps a spoiler inside something else marked as one (only a span is a spoiler)", () => {
    const html = formattedHtml({
      format: "org.matrix.custom.html",
      formatted_body: '<div data-mx-spoiler=""><span data-mx-spoiler="plot">secret</span></div>',
    })!;
    const box = document.createElement("div");
    box.innerHTML = html;
    const spoilers = box.querySelectorAll(".spoiler");
    expect(spoilers).toHaveLength(1);
    expect(spoilers[0].textContent).toBe("secret");
  });
});
