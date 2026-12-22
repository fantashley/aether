import type { MouseEvent } from "react";

/**
 * A message's sanitized HTML with a Copy button on each code block. The
 * button is beside the <pre>, not in it, so it stays put as long lines
 * scroll, and isn't part of what's selected or copied.
 */
export function withCopyButtons(html: string): string {
  if (!/<pre[\s>]/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const pre of doc.querySelectorAll("pre")) {
    if (pre.parentElement?.closest("pre")) continue;
    const box = doc.createElement("div");
    box.className = "code-block";
    pre.replaceWith(box);
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "code-copy";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code");
    box.append(pre, button);
  }
  // Reading HTML drops a line break that starts a <pre>: one more, so what's shown keeps the ones it has now.
  for (const pre of doc.querySelectorAll("pre")) {
    if (pre.firstChild?.nodeType === Node.TEXT_NODE && pre.firstChild.nodeValue?.startsWith("\n")) pre.prepend("\n");
  }
  return doc.body.innerHTML;
}

/** A spoiler not shown yet. (A message can give any element the class, a <pre> too.) */
const HIDDEN = ".spoiler:not(.revealed)";

/**
 * The code in a block, as it was sent: its line breaks kept, less the one
 * Markdown puts before </code></pre>, which would run a command pasted into
 * a terminal.
 */
export function codeIn(pre: Element): string {
  const code = pre.childNodes.length === 1 && pre.firstElementChild?.tagName === "CODE" ? pre.firstElementChild : null;
  const added = code?.lastChild?.nodeType === Node.TEXT_NODE && code.lastChild.nodeValue?.endsWith("\n");
  const copy = pre.cloneNode(true) as Element;
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  const text = copy.textContent ?? "";
  return added ? text.slice(0, -1) : text;
}

const resets = new WeakMap<Element, number>();

/** Copy the block whose button was clicked, and say so on the button. Whether it was one. */
export function copyCode(e: MouseEvent): boolean {
  // (Only ours: a message can't hold a button of its own.)
  const button = (e.target as Element).closest?.("button.code-copy");
  const pre = button?.parentElement?.querySelector("pre");
  if (!button || !pre) return false;
  const say = (text: string) => {
    button.textContent = text;
    button.setAttribute("aria-label", text);
    window.clearTimeout(resets.get(button));
    resets.set(
      button,
      window.setTimeout(() => {
        button.textContent = "Copy";
        button.setAttribute("aria-label", "Copy code");
      }, 2000),
    );
  };
  // What's hidden isn't copied until it's been shown.
  if (pre.closest(HIDDEN) || pre.querySelector(HIDDEN)) {
    say("Show the spoiler first");
    return true;
  }
  const failed = () => say("Couldn't copy");
  if (navigator.clipboard) navigator.clipboard.writeText(codeIn(pre)).then(() => say("Copied"), failed);
  else failed();
  return true;
}
