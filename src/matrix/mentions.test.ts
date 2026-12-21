import { describe, expect, it } from "vitest";
import type { Room, RoomMember } from "matrix-js-sdk";
import { editRange, insertMention, mentionLink, mentionQuery, mentionedUser, mentionsHtml, mentionsInMessage, remapMentions, suggestMembers, type Mention } from "./mentions";

const member = (userId: string, name: string) => ({ userId, name, rawDisplayName: name }) as unknown as RoomMember;
const room = (members: RoomMember[]) => ({ getJoinedMembers: () => members }) as unknown as Room;
const at = (text: string, name: string, userId: string, from = 0): Mention => {
  const start = text.indexOf(name, from);
  return { userId, name, start, end: start + name.length };
};
const link = (id: string, name: string) => `<a href="${mentionLink(id)}">${name}</a>`;

describe("the @-word being typed", () => {
  it("is an @ at the start or after a space, up to the caret", () => {
    expect(mentionQuery("@al", 3)).toEqual({ start: 0, query: "al" });
    expect(mentionQuery("hi @al", 6)).toEqual({ start: 3, query: "al" });
    expect(mentionQuery("hi @", 4)).toEqual({ start: 3, query: "" });
    expect(mentionQuery("hi @al there", 6)).toEqual({ start: 3, query: "al" });
  });

  it("isn't an email address, a finished word, or in code (as the Markdown will be read)", () => {
    expect(mentionQuery("me@al", 5)).toBeNull();
    expect(mentionQuery("@al ", 4)).toBeNull();
    expect(mentionQuery("`x @al`", 6)).toBeNull();
    expect(mentionQuery("`` x @al ``", 8)).toBeNull();
    expect(mentionQuery("```\n@al", 7)).toBeNull();
    expect(mentionQuery("    @al", 7)).toBeNull();
    expect(mentionQuery("`x` @al", 7)).toEqual({ start: 4, query: "al" });
  });
});

describe("suggesting people", () => {
  const people = [member("@ann:hs", "Ann Lee"), member("@bob:hs", "Bob"), member("@me:hs", "Me"), member("@zed:hs", "Zed Annex"), member("@lee:hs", "Carol")];

  it("puts names starting with it first, then IDs, then anything containing it; never me", () => {
    expect(suggestMembers(room(people), "an", "@me:hs").map((m) => m.userId)).toEqual(["@ann:hs", "@zed:hs"]);
    expect(suggestMembers(room(people), "lee", "@me:hs").map((m) => m.userId)).toEqual(["@ann:hs", "@lee:hs"]);
    expect(suggestMembers(room(people), "", "@me:hs").map((m) => m.userId)).toEqual(["@ann:hs", "@bob:hs", "@lee:hs", "@zed:hs"]);
    expect(suggestMembers(room(people), "", "@me:hs", 2)).toHaveLength(2);
  });
});

describe("keeping track of mentions as the text changes", () => {
  const text = "Bob said hi to Bob";
  const chosen = at(text, "Bob", "@bob:hs", 5); // the second Bob, the one picked

  it("moves those after a change, keeps those before, drops those it touches", () => {
    expect(remapMentions(text, "Oh, " + text, [chosen])).toEqual([{ ...chosen, start: chosen.start + 4, end: chosen.end + 4 }]);
    expect(remapMentions(text, text + "!", [chosen])).toEqual([chosen]);
    expect(remapMentions(text, "Bob said hi to Bo", [chosen])).toEqual([]);
    expect(remapMentions(text, "Bob said hi to Rob", [chosen])).toEqual([]);
    expect(remapMentions(text, "", [chosen])).toEqual([]);
  });

  it("inserting a mention replaces the @-word and keeps the others in place", () => {
    const first = at("Bob and @an", "Bob", "@bob:hs");
    const out = insertMention("Bob and @an!", [first], 8, 11, { userId: "@ann:hs", name: "Ann Lee" });
    expect(out.text).toBe("Bob and Ann Lee !");
    expect(out.caret).toBe(16);
    expect(out.mentions).toEqual([first, { userId: "@ann:hs", name: "Ann Lee", start: 8, end: 15 }]);
  });
});

describe("where an edit was", () => {
  it("comes from the selection before it and the caret after", () => {
    expect(editRange("Bob Bob", "Bob", { start: 0, end: 4 }, 0)).toEqual({ start: 0, end: 4 });
    expect(editRange("Bob Bob", "Bob Bo", { start: 7, end: 7 }, 6)).toEqual({ start: 6, end: 7 });
    expect(editRange("ab", "aXb", { start: 1, end: 1 }, 2)).toEqual({ start: 1, end: 1 });
    expect(editRange("abc", "ac", { start: 1, end: 1 }, 1)).toEqual({ start: 1, end: 2 });
    // A change the selection doesn't explain (autocorrect, say).
    expect(editRange("teh", "the", { start: 3, end: 3 }, 3)).toBeNull();
  });

  it("decides which of two same names a deletion took", () => {
    const first = { userId: "@bob:hs", name: "Bob", start: 0, end: 3 };
    expect(remapMentions("Bob Bob", "Bob", [first], { start: 0, end: 4 })).toEqual([]);
    expect(remapMentions("Bob Bob", "Bob", [first], { start: 3, end: 7 })).toEqual([first]);
  });
});

describe("sending mentions", () => {
  it("links only the mention picked, not the same name typed by hand", () => {
    const text = "Bob said hi to Bob";
    expect(mentionsHtml(text, [at(text, "Bob", "@bob:hs", 5)])).toEqual({ html: `<p>Bob said hi to ${link("@bob:hs", "Bob")}</p>`, userIds: ["@bob:hs"] });
  });

  it("links every mention of the same person, listing them once", () => {
    const text = "Bob, Bob!";
    const out = mentionsHtml(text, [at(text, "Bob", "@bob:hs"), at(text, "Bob", "@bob:hs", 1)]);
    expect(out).toEqual({ html: `<p>${link("@bob:hs", "Bob")}, ${link("@bob:hs", "Bob")}!</p>`, userIds: ["@bob:hs"] });
  });

  it("leaves mentions in code as plain text, mentioning no one", () => {
    for (const text of ["`` Bob ``", "    Bob", "```\nBob\n```", "`a\nBob`"]) {
      const out = mentionsHtml(text, [at(text, "Bob", "@bob:hs")]);
      expect(out.userIds).toEqual([]);
      expect(out.html ?? "").not.toContain("matrix.to");
    }
  });

  it("drops a mention whose text is gone, and keeps Markdown around one", () => {
    const stale: Mention = { userId: "@bob:hs", name: "Bob", start: 0, end: 3 };
    expect(mentionsHtml("Rob", [stale])).toEqual({ html: null, userIds: [] });
    const text = "**hi** Bob";
    expect(mentionsHtml(text, [at(text, "Bob", "@bob:hs")]).html).toBe(`<p><strong>hi</strong> ${link("@bob:hs", "Bob")}</p>`);
  });

  it("escapes a name's HTML", () => {
    const text = "hey <b>x</b>";
    expect(mentionsHtml(text, [at(text, "<b>x</b>", "@x:hs")]).html).toBe(`<p>hey <a href="${mentionLink("@x:hs")}">&lt;b&gt;x&lt;/b&gt;</a></p>`);
  });
});

describe("mentions in a message being edited", () => {
  it("a link to someone not in m.mentions stays a link, notifying no one", () => {
    const body = "see Bob";
    expect(mentionsInMessage(body, `see ${link("@bob:hs", "Bob")}`, [])).toEqual({ mentions: [{ ...at(body, "Bob", "@bob:hs"), silent: true }], others: [] });
    expect(mentionsHtml(body, [{ ...at(body, "Bob", "@bob:hs"), silent: true }])).toEqual({ html: `<p>see ${link("@bob:hs", "Bob")}</p>`, userIds: [] });
  });

  it("a link stays on the appearance of the name it was on", () => {
    const body = "Bob said hi to Bob";
    expect(mentionsInMessage(body, `Bob said hi to ${link("@bob:hs", "Bob")}`, ["@bob:hs"]).mentions).toEqual([at(body, "Bob", "@bob:hs", 5)]);
  });

  it("skip a name in a link's address or in code, as the body renders", () => {
    const body = "[docs](https://example.org/Bob) `Bob` Bob";
    const html = `<a href="https://example.org/Bob">docs</a> <code>Bob</code> ${link("@bob:hs", "Bob")}`;
    expect(mentionsInMessage(body, html, ["@bob:hs"]).mentions).toEqual([{ userId: "@bob:hs", name: "Bob", start: body.lastIndexOf("Bob"), end: body.length }]);
  });

  it("leave a link written in Markdown as written, and count past it", () => {
    const body = `[Bob](${mentionLink("@bob:hs")}) and Bob`;
    const html = `${link("@bob:hs", "Bob")} and ${link("@bob:hs", "Bob")}`;
    const { mentions } = mentionsInMessage(body, html, ["@bob:hs"]);
    expect(mentions).toEqual([{ userId: "@bob:hs", name: "Bob", start: body.lastIndexOf("Bob"), end: body.length }]);
    // Written link, then the name plainly, then the mention.
    const body2 = `[Bob](${mentionLink("@bob:hs")}) Bob Bob`;
    const html2 = `${link("@bob:hs", "Bob")} Bob ${link("@bob:hs", "Bob")}`;
    expect(mentionsInMessage(body2, html2, ["@bob:hs"]).mentions).toEqual([{ userId: "@bob:hs", name: "Bob", start: body2.lastIndexOf("Bob"), end: body2.length }]);
    // A written link after a mention of the same person (#123): the mention
    // stays on the first name, not moved to the middle one.
    const body3 = `Bob Bob [Bob](${mentionLink("@bob:hs")})`;
    const html3 = `<p>${link("@bob:hs", "Bob")} Bob ${link("@bob:hs", "Bob")}</p>`;
    expect(mentionsInMessage(body3, html3, ["@bob:hs"]).mentions).toEqual([{ userId: "@bob:hs", name: "Bob", start: 0, end: 3 }]);
    // Markdown in an earlier mention's name, sent literally, doesn't throw
    // off where the written link is.
    const body4 = `*Alice* [Bob](${mentionLink("@bob:hs")}) Bob Bob`;
    const picked: Mention[] = [
      { userId: "@alice:hs", name: "*Alice*", start: 0, end: 7 },
      { userId: "@bob:hs", name: "Bob", start: body4.lastIndexOf("Bob"), end: body4.length },
    ];
    const sent = mentionsHtml(body4, picked);
    expect(mentionsInMessage(body4, sent.html ?? undefined, sent.userIds).mentions).toEqual(picked);
    // The same with a name in code, and with an emoji-only name.
    const body5 = `\`Alice\` [Bob](${mentionLink("@bob:hs")}) Bob Bob`;
    const picked5: Mention[] = [
      { userId: "@alice:hs", name: "`Alice`", start: 0, end: 7 },
      { userId: "@bob:hs", name: "Bob", start: body5.lastIndexOf("Bob"), end: body5.length },
    ];
    const sent5 = mentionsHtml(body5, picked5);
    expect(mentionsInMessage(body5, sent5.html ?? undefined, sent5.userIds).mentions).toEqual(picked5);
    const body6 = `🐱 🐱 [🐱](${mentionLink("@bob:hs")})`;
    const picked6: Mention[] = [{ userId: "@bob:hs", name: "🐱", start: 0, end: "🐱".length }];
    const sent6 = mentionsHtml(body6, picked6);
    expect(mentionsInMessage(body6, sent6.html ?? undefined, sent6.userIds).mentions).toEqual(picked6);
    // A shortcut reference link written to them: its label isn't a plain Bob.
    const body7 = `[Bob] Bob Bob\n\n[Bob]: ${mentionLink("@bob:hs")}`;
    const picked7: Mention[] = [{ userId: "@bob:hs", name: "Bob", start: 10, end: 13 }];
    const sent7 = mentionsHtml(body7, picked7);
    expect(mentionsInMessage(body7, sent7.html ?? undefined, sent7.userIds).mentions).toEqual(picked7);
    // A name that's a link in itself (an email autolink) stays a mention.
    const body8 = "hello <alice@example.org>";
    const picked8: Mention[] = [{ userId: "@alice:hs", name: "<alice@example.org>", start: 6, end: body8.length }];
    const sent8 = mentionsHtml(body8, picked8);
    expect(mentionsInMessage(body8, sent8.html ?? undefined, sent8.userIds).mentions).toEqual(picked8);
    // Sent again: one link as written, one as a mention; neither nested.
    expect(mentionsHtml(body, mentions).html).toBe(`<p>${link("@bob:hs", "Bob")} and ${link("@bob:hs", "Bob")}</p>`);
  });

  it("come from its links, by their labels, in order; m.mentions without a link stay", () => {
    const body = "Anne, Bob, and Anne again";
    const html = `${link("@ann:hs", "Anne")}, Bob, and ${link("@ann:hs", "Anne")} again`;
    expect(mentionsInMessage(body, html, ["@ann:hs", "@carol:hs"])).toEqual({
      mentions: [at(body, "Anne", "@ann:hs"), at(body, "Anne", "@ann:hs", 1)],
      others: ["@carol:hs"],
    });
  });

  it("reads a mention link back to its user, however @ is written", () => {
    expect(mentionedUser(mentionLink("@ann:hs"))).toBe("@ann:hs");
    expect(mentionedUser("https://matrix.to/#/@ann:hs")).toBe("@ann:hs");
    expect(mentionedUser("https://matrix.to/#/#room:hs")).toBeNull();
    expect(mentionedUser("https://matrix.to/#/!r:hs/$e")).toBeNull();
    expect(mentionedUser("https://example.com/#/@ann:hs")).toBeNull();
  });
});
