import { describe, expect, it } from "vitest";
import { emoticonBefore } from "./emoticons";

const at = (text: string, mentions = [] as { userId: string; name: string; start: number; end: number }[]) => emoticonBefore(text, text.length, mentions as never)?.emoji ?? null;

describe("emoticonBefore (#236)", () => {
  it("finds an emoticon that's a word of its own", () => {
    expect(at(":P")).toBe("😛");
    expect(at("hi :)")).toBe("🙂");
    expect(at("line\n<3")).toBe("❤️");
    expect(emoticonBefore("so ;) then", 5)).toEqual({ start: 3, typed: ";)", emoji: "😉" });
  });

  it("leaves everything else alone", () => {
    for (const text of ["10:30)", "(see this:)", "http://", "https:/", "foo:D", ":potato", ":P.", "8)", "B)", "C:/", ":", ""]) expect(at(text), text).toBeNull();
  });

  it("leaves code, mentions, and commands sent as typed alone", () => {
    expect(at("`a :)")).toBeNull();
    expect(at("```\na :)")).toBeNull();
    for (const text of ["/plain hi :)", " /plain hi :)", "/html hi :)", "/nick Alice :)", "/topic Friday :)", "/unknown :)"]) expect(at(text), text).toBeNull();
    expect(at("/me smiles :)")).toBe("🙂");
    expect(at("//slash :)")).toBe("🙂");
    // Code only once the command, or the space before it, is gone.
    expect(at("/me ~~~\nexample :)")).toBeNull();
    expect(at("    ~~~\nexample :)")).toBeNull();
    expect(at("Bob :)", [{ userId: "@bob:hs", name: "Bob :)", start: 0, end: 6 }])).toBeNull();
  });

  it("takes an edited message as it is, with no commands", () => {
    const code = "/me\n\n    echo :)";
    expect(at(code)).toBe("🙂");
    expect(emoticonBefore(code, code.length, [], true)).toBeNull();
    expect(emoticonBefore("/plain hi :)", 12, [], true)?.emoji).toBe("🙂");
  });

  it("leaves Markdown's own syntax alone", () => {
    expect(at("[docs]\n\n[docs]: :/")).toBeNull();
    expect(at("[docs]( :)")).toBeNull();
    expect(at("*hi :*")).toBeNull();
    expect(at("**bold** and :)")).toBe("🙂");
    expect(at("> quoted </3")).toBe("💔");
  });
});
