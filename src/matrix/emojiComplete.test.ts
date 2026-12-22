import { describe, expect, it } from "vitest";
import { emojiQuery } from "./emojiComplete";

describe("emojiQuery", () => {
  const at = (text: string) => emojiQuery(text, text.length);
  it("finds a :name at the start or after a space", () => {
    expect(at(":sm")).toEqual({ start: 0, query: "sm" });
    expect(at("hi :+1")).toEqual({ start: 3, query: "+1" });
  });
  it("leaves times, links, smileys and code alone", () => {
    for (const text of ["10:30", "https://ex", ":D", ":)", "a:smile", ": smile", "`x :smi", "```\n:smi"]) {
      if (text.startsWith("`x")) expect(emojiQuery(text + "`", text.length)).toBeNull();
      else expect(at(text)).toBeNull();
    }
  });
  it("leaves code still being typed alone, but not text after closed code", () => {
    expect(at("`echo :tada")).toBeNull();
    expect(at("``a ` b :tada")).toBeNull();
    expect(at("`x` :tada")).toEqual({ start: 4, query: "tada" });
  });
});
