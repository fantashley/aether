import { afterEach, describe, expect, it } from "vitest";
import { bundledPreviewOf, hidePreview, isPreviewHidden, previewLinkOf, toLinkPreview } from "./previews";

afterEach(() => localStorage.clear());

const html = (formatted_body: string, body = "") => ({ msgtype: "m.text", body, format: "org.matrix.custom.html", formatted_body });

describe("which link to preview", () => {
  it("takes the first http(s) link in a plain message", () => {
    expect(previewLinkOf({ body: "see https://example.org/a, and http://two.example" }, false)).toBe("https://example.org/a");
    expect(previewLinkOf({ body: "no links here" }, false)).toBeNull();
  });

  it("leaves out links in code, Matrix permalinks, and the quoted reply", () => {
    expect(previewLinkOf({ body: "`https://code.example` and https://real.example" }, false)).toBe("https://real.example/");
    expect(previewLinkOf({ body: "```\nhttps://fenced.example\n```" }, false)).toBeNull();
    expect(previewLinkOf({ body: "https://matrix.to/#/!r:hs/$e then https://real.example" }, false)).toBe("https://real.example/");
    expect(previewLinkOf({ body: "> <@a:hs> https://quoted.example\n\nthanks" }, true)).toBeNull();
  });

  it("in a formatted message, takes the first link's href, skipping code, spoilers and the reply", () => {
    expect(previewLinkOf(html('<a href="https://named.example/x">named</a>'), false)).toBe("https://named.example/x");
    expect(previewLinkOf(html('<code>https://c.example</code><span data-mx-spoiler><a href="https://s.example">s</a></span>'), false)).toBeNull();
    expect(previewLinkOf(html('<mx-reply><a href="https://r.example">r</a></mx-reply>ok'), true)).toBeNull();
    expect(previewLinkOf(html('<a href="mailto:a@b.c">mail</a> plain https://bare.example'), false)).toBe("https://bare.example/");
  });
});

describe("which link to preview in formatted text, read in order", () => {
  it("doesn't run a URL into the next paragraph or line", () => {
    expect(previewLinkOf(html("<p>https://example.org/path</p><p>private</p>"), false)).toBe("https://example.org/path");
    expect(previewLinkOf(html("https://example.org/a<br>secret"), false)).toBe("https://example.org/a");
    expect(previewLinkOf(html("<ul><li>https://one.example</li><li>two</li></ul>"), false)).toBe("https://one.example/");
  });

  it("takes whichever comes first, a written-out URL or a link", () => {
    expect(previewLinkOf(html('https://first.example<br><a href="https://second.example">second</a>'), false)).toBe("https://first.example/");
    expect(previewLinkOf(html('<a href="https://first.example">first</a> then https://second.example'), false)).toBe("https://first.example/");
    expect(previewLinkOf(html('see <b>https://bold.example</b> and <a href="https://later.example">x</a>'), false)).toBe("https://bold.example/");
  });

  it("goes past links it can't use, code and spoilers, to the next one", () => {
    expect(previewLinkOf(html('<a href="https://matrix.to/#/@a:hs">A</a> <code>https://c.example</code> https://ok.example'), false)).toBe("https://ok.example/");
    expect(previewLinkOf(html('<span data-mx-spoiler>https://hidden.example</span><a href="https://shown.example">s</a>'), false)).toBe("https://shown.example/");
    // A link's text isn't a link of its own.
    expect(previewLinkOf(html('<a href="mailto:a@b.c">https://text.example</a>'), false)).toBeNull();
  });
});

describe("the sender's list of previews", () => {
  const entry = (url: unknown, more: object = {}) => ({ "matrix:matched_url": url, ...more });
  const message = (list: unknown, body = "https://a.example and https://b.example/x") => ({ msgtype: "m.text", body, "m.url_previews": list });

  it("says which links to ask about: the first of them in the message, or none", () => {
    expect(previewLinkOf(message([entry("https://b.example/x")]), false)).toBe("https://b.example/x");
    expect(previewLinkOf(message([]), false)).toBeNull();
    expect(previewLinkOf(message([entry("https://elsewhere.example")]), false)).toBeNull();
    expect(previewLinkOf(message([null, 3, entry({ toString: null }), entry("https://a.example")]), false)).toBe("https://a.example/");
    // Not a list: as if it weren't there.
    expect(previewLinkOf(message("no"), false)).toBe("https://a.example/");
  });

  it("gives the first link's preview that has something to show, only for links that are there to see", () => {
    const list = [entry("https://elsewhere.example", { "og:title": "Not here" }), entry("https://a.example"), entry("https://b.example/x", { "og:title": "B", "og:image": "mxc://hs/i" })];
    expect(bundledPreviewOf(message(list), false)).toEqual({ url: "https://b.example/x", title: "B", image: "mxc://hs/i" });
    expect(bundledPreviewOf(message(list, "none"), false)).toBeNull();
    expect(bundledPreviewOf({ ...html('<span data-mx-spoiler><a href="https://b.example/x">x</a></span>', "https://b.example/x"), "m.url_previews": list }, false)).toBeNull();
    for (const hidden of ['<a href="https://b.example/x"><span data-mx-spoiler>https://b.example/x</span></a>', '<details><summary>more</summary><a href="https://b.example/x">x</a></details>'])
      expect(bundledPreviewOf({ ...html(hidden, "https://b.example/x"), "m.url_previews": list }, false), hidden).toBeNull();
    expect(bundledPreviewOf({ msgtype: "m.text", body: "https://a.example" }, false)).toBeNull();
  });

  it("reads the older names, and no encrypted image that isn't whole", () => {
    const old = { msgtype: "m.text", body: "https://a.example", "com.beeper.linkpreviews": [{ matched_url: "https://a.example", "og:title": "A", "beeper:image:encryption": { url: "mxc://hs/i" } }] };
    expect(bundledPreviewOf(old, false)).toEqual({ url: "https://a.example/", title: "A" });
  });
});

describe("reading the server's preview", () => {
  it("reads the title, description, site and an mxc image with its size", () => {
    expect(
      toLinkPreview("https://x.example", {
        "og:title": "  A   title ",
        "og:description": "About it",
        "og:site_name": "X",
        "og:image": "mxc://hs/img",
        "og:image:width": "640",
        "og:image:height": 320,
      }),
    ).toEqual({ url: "https://x.example", title: "A title", description: "About it", siteName: "X", image: "mxc://hs/img", imageWidth: 640, imageHeight: 320 });
  });

  it("shows nothing without a title or description, takes images only from mxc, and clips long text", () => {
    expect(toLinkPreview("u", { "og:image": "mxc://hs/i" })).toBeNull();
    expect(toLinkPreview("u", null)).toBeNull();
    expect(toLinkPreview("u", { "og:title": "T", "og:image": "https://evil.example/i.png" })!.image).toBeUndefined();
    expect(toLinkPreview("u", { "og:title": "T", "og:description": "T" })!.description).toBeUndefined();
    const long = toLinkPreview("u", { "og:title": "x".repeat(500) })!.title!;
    expect(long.length).toBe(200);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("hiding a preview", () => {
  it("remembers hidden previews on this device, forgetting the oldest past 500", () => {
    hidePreview("$a");
    expect(isPreviewHidden("$a")).toBe(true);
    expect(isPreviewHidden("$b")).toBe(false);
    for (let i = 0; i < 500; i++) hidePreview(`$n${i}`);
    expect(isPreviewHidden("$a")).toBe(false);
    expect(isPreviewHidden("$n499")).toBe(true);
  });

  it("copes with storage holding something else", () => {
    localStorage.setItem("aether.hiddenPreviews", "{bad");
    expect(isPreviewHidden("$a")).toBe(false);
    hidePreview("$a");
    expect(isPreviewHidden("$a")).toBe(true);
  });
});
