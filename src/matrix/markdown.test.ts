import { describe, expect, it } from "vitest";
import { inCodeFence, markdownHtml } from "./markdown";
import { escapeMarkdown, insertQuote, quoteText } from "./quote";

describe("markdown for sending", () => {
  it("leaves plain messages plain", () => {
    expect(markdownHtml("hello")).toBeNull();
    expect(markdownHtml("two\nlines & <stuff>")).toBeNull();
    expect(markdownHtml("snake_case_word and 2 * 3")).toBeNull();
  });

  it("sends code blocks, keeping their lines and escaping their contents", () => {
    expect(markdownHtml("```js\nif (a < b) {\n\n  go();\n}\n```")).toBe(
      '<pre><code class="language-js">if (a &lt; b) {\n\n  go();\n}\n</code></pre>',
    );
    expect(markdownHtml("run `ls -la` now")).toBe("<p>run <code>ls -la</code> now</p>");
  });

  it("sends quotes and emphasis, and escapes raw HTML", () => {
    expect(markdownHtml("> quoted\n> two\n\nreply")).toBe("<blockquote>\n<p>quoted<br>\ntwo</p>\n</blockquote>\n<p>reply</p>");
    expect(markdownHtml("**bold** <img src=x onerror=alert(1)>")).toBe(
      "<p><strong>bold</strong> &lt;img src=x onerror=alert(1)&gt;</p>",
    );
  });

  it("knows when the caret is inside an open code fence", () => {
    expect(inCodeFence("```")).toBe(true);
    expect(inCodeFence("text\n```py\nx = 1")).toBe(true);
    expect(inCodeFence("```\ncode\n```")).toBe(false);
    expect(inCodeFence("say ``` mid-line")).toBe(false);
  });

  it("closes a fence only as CommonMark does", () => {
    // A shorter run doesn't close a longer fence.
    expect(inCodeFence("````\n```")).toBe(true);
    expect(inCodeFence("````\n```\n````")).toBe(false);
    // The other character, or a run with an info string, doesn't close it.
    expect(inCodeFence("```\n~~~")).toBe(true);
    expect(inCodeFence("```\n```js")).toBe(true);
    expect(inCodeFence("~~~\n~~~~  ")).toBe(false);
    // A backtick fence's info string can't hold backticks, so this is no fence.
    expect(inCodeFence("``` a`b")).toBe(false);
    // Four spaces in is not a fence.
    expect(inCodeFence("    ```")).toBe(false);
  });
});

describe("quoting", () => {
  it("quotes every line, then leaves a blank line", () => {
    expect(quoteText("one\n\ntwo\n")).toBe("> one\n>\n> two\n\n");
  });

  it("keeps quoted text literal, so it can't reach the rest of the message", () => {
    const html = markdownHtml(quoteText("[docs]: https://example.org") + "See [docs]");
    expect(html).toBe("<blockquote>\n<p>[docs]: https://example.org</p>\n</blockquote>\n<p>See [docs]</p>");
    for (const line of ["*not bold* _nor this_", "# not a heading", "- not a list", "1. nor this", "`x` <https://a.b> &amp; ~~~", "![img](u) \\", "        indented"]) {
      const out = markdownHtml(`> ${escapeMarkdown(line)}`)!;
      const text = out.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
      expect(text).toBe(line.trimStart());
      expect(out).not.toMatch(/<(em|strong|h1|ul|ol|code|a|img|pre)\b/);
    }
  });

  it("puts the quote on lines of its own at the caret", () => {
    expect(insertQuote("", { start: 0, end: 0 }, "> q\n\n")).toEqual({ text: "> q\n\n", caret: 5 });
    expect(insertQuote("hi there", { start: 2, end: 2 }, "> q\n\n")).toEqual({ text: "hi\n\n> q\n\n there", caret: 9 });
    expect(insertQuote("hi\n", { start: 3, end: 3 }, "> q\n\n")).toEqual({ text: "hi\n> q\n\n", caret: 8 });
  });
});
