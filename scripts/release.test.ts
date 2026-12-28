// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { broughtNotes, COPIES, DRAFT, draftNotes, nextVersion, notesFor, problems, taggedCommit, versionsIn, withNotes, withVersion } from "./release.ts";

const read = (file: string) => readFileSync(join(import.meta.dirname, "..", file), "utf8");
const LOG = "# Changelog\n\nIntro.\n\n## 0.10.0 (2027-01-02)\n\n### New\n\n- Ten\n\n## 0.1.0 (2026-12-28)\n\n- One\n";

describe("the next version", () => {
  it("goes up by a part, or to a later version", () => {
    expect(nextVersion("0.1.9", "patch")).toBe("0.1.10");
    expect(nextVersion("0.1.9", "minor")).toBe("0.2.0");
    expect(nextVersion("0.1.9", "major")).toBe("1.0.0");
    expect(nextVersion("0.9.0", "0.10.0")).toBe("0.10.0");
  });

  it("refuses one that isn't later, or that Apple wouldn't take", () => {
    for (const to of ["0.1.9", "0.1.8", "0.0.10", "1.0.0-beta.1", "1.0", "01.0.0", "next"]) expect(() => nextVersion("0.1.9", to)).toThrow();
  });
});

describe("the files with a copy of the version", () => {
  it.each(COPIES)("changes only the version in $file", ({ file, patterns }) => {
    const text = read(file);
    const old = versionsIn(text, patterns)[0]!;
    const next = withVersion(text, patterns, "98.76.54");
    expect(versionsIn(next, patterns)).toEqual(patterns.map(() => "98.76.54"));
    expect(next.split("98.76.54")).toHaveLength(patterns.length + 1);
    expect(withVersion(next, patterns, old)).toBe(text);
  });

  it("refuses a file where any of its versions isn't found", () => {
    const { patterns } = COPIES[0];
    expect(() => withVersion('{\n  "name": "aether",\n  "version": "0.1.0"\n}', patterns, "0.2.0")).toThrow("No version found");
    expect(() => withVersion("", patterns, "0.2.0")).toThrow("No version found");
  });

  it("says which disagree, and when the notes are missing or a draft", () => {
    const version = versionsIn(read("package.json"), [/("version": ")([^"]+)(")/])[0]!;
    const files = (changed: Record<string, string>) => (file: string) => changed[file] ?? read(file);
    const notes = `## ${version} (2026-12-28)\n\n- One\n`;
    expect(problems(files({ "CHANGELOG.md": notes }))).toEqual([]);
    const { file, patterns } = COPIES[1];
    expect(problems(files({ "CHANGELOG.md": notes, [file]: withVersion(read(file), patterns, "9.9.9") }))).toEqual([expect.stringContaining(`${file} has version 9.9.9`)]);
    expect(problems(files({ "CHANGELOG.md": "# Changelog\n" }))).toEqual([expect.stringContaining("no notes")]);
    expect(problems(files({ "CHANGELOG.md": withNotes("", version, "2026-12-28", DRAFT) }))).toEqual([expect.stringContaining("still a draft")]);
  });
});

describe("a version's tag", () => {
  it("is found on its commit, whether or not it's annotated", () => {
    const refs = "aaa\trefs/tags/v0.1.0\nbbb\trefs/tags/v0.2.0\nccc\trefs/tags/v0.2.0^{}\n";
    expect(taggedCommit(refs, "0.1.0")).toBe("aaa");
    expect(taggedCommit(refs, "0.2.0")).toBe("ccc");
    expect(taggedCommit(refs, "0.3.0")).toBeUndefined();
    expect(taggedCommit("", "0.1.0")).toBeUndefined();
  });
});

describe("release notes", () => {
  it("finds a version's own section", () => {
    expect(notesFor(LOG, "0.10.0")).toBe("### New\n\n- Ten");
    expect(notesFor(LOG, "0.1.0")).toBe("- One");
    expect(notesFor(LOG, "0.1")).toBeNull();
    expect(notesFor("# Changelog\n\n## 0.1.0 (2026-12-28)", "0.1.0")).toBe("");
  });

  it("adds a section above the others", () => {
    const log = withNotes(LOG, "0.11.0", "2027-02-03", "- Eleven");
    expect(log).toBe(LOG.replace("## 0.10.0", "## 0.11.0 (2027-02-03)\n\n- Eleven\n\n## 0.10.0"));
    expect(notesFor(withNotes("# Changelog\n\n", "0.1.0", "2026-12-28", "- One"), "0.1.0")).toBe("- One");
  });

  it("finds the commit that brought them, whatever was tagged or edited since", () => {
    const at: Record<string, string> = { d: "## 0.2.0\n\n- Two, edited", c: "## 0.2.0 (2027-01-01)\n\n- Two", b: "## 0.1.0\n\n- One", a: "" };
    expect(broughtNotes(["d", "c", "b", "a"], (commit) => at[commit], "0.2.0")).toBe("c");
    expect(broughtNotes(["b", "a"], (commit) => at[commit], "0.1.0")).toBe("b");
  });

  it("drafts them from what's merged", () => {
    expect(
      draftNotes([
        { subject: "Merge pull request #305 from fantashley/read-pdfs", body: "Read PDFs in Aether\n\nMore" },
        { subject: "Fix a typo (#306)", body: "" },
      ]),
    ).toBe("- Read PDFs in Aether (#305)\n- Fix a typo (#306)");
  });
});
