import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { formattedHtml } from "../matrix/events";
import { renderMarkdown } from "../matrix/markdown";
import { copyCode, withCopyButtons } from "./codeBlocks";

const writeText = vi.fn(async (_: string) => {});
beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

const show = (html: string) =>
  render(<span onClick={copyCode} dangerouslySetInnerHTML={{ __html: withCopyButtons(formattedHtml({ format: "org.matrix.custom.html", formatted_body: html })!) }} />);

describe("copying a code block (#241)", () => {
  it("copies the block's code as it was sent, and says so for a moment", async () => {
    show(renderMarkdown("Try\n```sh\nif a <b; then\n\n  echo \"&\"\nfi\n```\nor\n```\ntwo\n```"));
    const [first, second] = screen.getAllByRole("button", { name: "Copy code" });
    await act(async () => void fireEvent.click(first));
    expect(writeText).toHaveBeenLastCalledWith('if a <b; then\n\n  echo "&"\nfi');
    expect(first.textContent).toBe("Copied");
    expect(second.textContent).toBe("Copy");
    act(() => void vi.advanceTimersByTime(2100));
    expect(first.textContent).toBe("Copy");
    await act(async () => void fireEvent.click(second));
    expect(writeText).toHaveBeenLastCalledWith("two");
  });

  it("keeps line breaks sent as <br>", async () => {
    show("<pre>one<br>two</pre>");
    await act(async () => void fireEvent.click(screen.getByRole("button")));
    expect(writeText).toHaveBeenCalledWith("one\ntwo");
  });

  it("keeps blank lines at the start and end of a block sent as HTML", async () => {
    show("<pre>\n\n\none\n</pre><pre><code>two<br></code></pre>");
    const [first, second] = screen.getAllByRole("button");
    // Shown as before: the button's markup costs the block none of its lines.
    const before = document.createElement("div");
    before.innerHTML = formattedHtml({ format: "org.matrix.custom.html", formatted_body: "<pre>\n\n\none\n</pre>" })!;
    expect(document.querySelector("pre")!.textContent).toBe(before.textContent);
    await act(async () => void fireEvent.click(first));
    expect(writeText).toHaveBeenLastCalledWith(before.textContent);
    expect(before.textContent).toMatch(/one\n$/);
    await act(async () => void fireEvent.click(second));
    expect(writeText).toHaveBeenLastCalledWith("two\n");
  });

  it("doesn't copy a spoiler in the code until it's been shown", async () => {
    show("<pre>the code is <span data-mx-spoiler>1234</span></pre>");
    const button = screen.getByRole("button", { name: "Copy code" });
    await act(async () => void fireEvent.click(button));
    expect(writeText).not.toHaveBeenCalled();
    expect(button.textContent).toBe("Show the spoiler first");
    document.querySelector(".spoiler")!.classList.add("revealed");
    await act(async () => void fireEvent.click(button));
    expect(writeText).toHaveBeenCalledWith("the code is 1234");
  });

  it("doesn't copy a block that's itself hidden as a spoiler", async () => {
    show('<pre class="spoiler">secret</pre>');
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Copy code" })));
    expect(writeText).not.toHaveBeenCalled();
  });

  it("says so if it can't", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    show("<pre>x</pre>");
    await act(async () => void fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("button").textContent).toBe("Couldn't copy");
  });

  it("leaves other messages, and inline code, as they are", () => {
    expect(withCopyButtons("<p>a <code>b</code></p>")).toBe("<p>a <code>b</code></p>");
    // Nothing a message holds can pass for the button.
    show('<pre>x</pre><button class="code-copy">fake</button>');
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
});
