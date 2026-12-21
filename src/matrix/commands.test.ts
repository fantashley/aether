import { describe, expect, it } from "vitest";
import { commandHints, escapeMarkdown, parseCommand } from "./commands";
import { markdownHtml } from "./markdown";

describe("slash commands", () => {
  it("reads a command and where its arguments start", () => {
    expect(parseCommand("/me waves")).toEqual({ name: "me", args: "waves", at: 4 });
    expect(parseCommand("/ME   waves ")).toEqual({ name: "me", args: "waves", at: 6 });
    expect(parseCommand("/leave")).toEqual({ name: "leave", args: "", at: 6 });
    expect(parseCommand("/topic line one\nline two")).toEqual({ name: "topic", args: "line one\nline two", at: 7 });
  });

  it("leaves ordinary messages alone: an escaped slash, a path, a bare slash", () => {
    expect(parseCommand("//me waves")).toBeNull();
    expect(parseCommand("/usr/bin is a path")).toBeNull();
    expect(parseCommand("/ hello")).toBeNull();
    expect(parseCommand("hi /me")).toBeNull();
  });

  it("suggests commands while only the name is typed", () => {
    expect(commandHints("/").length).toBeGreaterThan(5);
    expect(commandHints("/sp").map((c) => c.name)).toEqual(["spoiler"]);
    expect(commandHints("/me ")).toEqual([]);
    expect(commandHints("me")).toEqual([]);
  });

  it("escapes a face so Markdown sends it as written", () => {
    const html = markdownHtml(`${escapeMarkdown("¯\\_(ツ)_/¯")} *hi*`);
    expect(html).toContain("¯\\_(ツ)_/¯");
  });
});
