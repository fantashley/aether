// Aether's version, and its release notes. See "Releasing" in the README.
//
//   npm run release -- patch     start a release: patch, minor, major or a version
//   npm run release:check        whether every file agrees on the version, and it has notes
//   npm run -s release:notes     the current version's notes
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
/** Left in a draft of the notes, so that one can't be released before it's been edited. */
export const DRAFT = "<!-- Draft: edit these into notes for the people who use Aether, then delete this line. -->";

/** An Info.plist's versions. */
const PLIST = [/(<key>CFBundleShortVersionString<\/key>\s*<string>)([^<]+)(<)/, /(<key>CFBundleVersion<\/key>\s*<string>)([^<]+)(<)/];

/**
 * Where else package.json's version is written. Tauri reads package.json
 * itself, and writes it into Info.plist when it builds: kept the same here, a
 * build leaves that file as it was. Each pattern has the version as its second group.
 */
export const COPIES: { file: string; patterns: RegExp[] }[] = [
  {
    file: "package-lock.json",
    patterns: [/^(\{\s*"name": "aether",\s*"version": ")([^"]+)(")/, /("": \{\s*"name": "aether",\s*"version": ")([^"]+)(")/],
  },
  { file: "src-tauri/Cargo.toml", patterns: [/^(\[package\]\nname = "aether"\nversion = ")([^"]+)(")/] },
  { file: "src-tauri/Cargo.lock", patterns: [/(\nname = "aether"\nversion = ")([^"]+)(")/] },
  {
    file: "src-tauri/gen/apple/project.yml",
    // The app's, then its notification extension's.
    patterns: [
      /(CFBundleShortVersionString: )(\S+)()/,
      /(CFBundleVersion: ")([^"]+)(")/,
      /(\n  NotificationText:\n[^]*?CFBundleShortVersionString: )(\S+)()/,
      /(\n  NotificationText:\n[^]*?CFBundleVersion: ")([^"]+)(")/,
    ],
  },
  {
    file: "src-tauri/gen/apple/aether_iOS/Info.plist",
    patterns: PLIST,
  },
  { file: "src-tauri/gen/apple/NotificationText/Info.plist", patterns: PLIST },
];
const PACKAGE: (typeof COPIES)[number] = { file: "package.json", patterns: [/("version": ")([^"]+)(")/] };

/** The versions written in a file, one for each pattern. */
export function versionsIn(text: string, patterns: RegExp[]): (string | undefined)[] {
  return patterns.map((p) => p.exec(text)?.[2]);
}

/** Refuses a file that a version isn't found in, rather than leave it behind. */
export function withVersion(text: string, patterns: RegExp[], version: string): string {
  return patterns.reduce((t, p) => {
    if (!p.test(t)) throw new Error(`No version found by ${p}`);
    return t.replace(p, (_, before: string, _old, after: string) => before + version + after);
  }, text);
}

/** The next version. Only three plain numbers: Apple takes nothing else. */
export function nextVersion(current: string, to: string): string {
  const now = parse(current);
  if (!now) throw new Error(`The current version, ${current}, isn't three numbers`);
  const [major, minor, patch] = now;
  if (to === "major") return `${major + 1}.0.0`;
  if (to === "minor") return `${major}.${minor + 1}.0`;
  if (to === "patch") return `${major}.${minor}.${patch + 1}`;
  const next = parse(to);
  if (!next) throw new Error(`Say patch, minor, major or a version like 1.2.3, not "${to}"`);
  const differs = next.findIndex((n, i) => n !== now[i]);
  if (differs < 0 || next[differs] < now[differs]) throw new Error(`${to} isn't after ${current}`);
  return to;
}

function parse(version: string): number[] | null {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ? version.split(".").map(Number) : null;
}

/** A version's section of the changelog, without its heading. */
export function notesFor(changelog: string, version: string): string | null {
  const section = changelog.split(/^## /m).slice(1).find((s) => s.startsWith(`${version} `) || s.startsWith(`${version}\n`));
  return section === undefined ? null : section.replace(/^.*/, "").trim();
}

/** Add a version's section above the others. */
export function withNotes(changelog: string, version: string, date: string, notes: string): string {
  const first = changelog.search(/^## /m);
  const at = first < 0 ? changelog.length : first;
  return `${changelog.slice(0, at)}## ${version} (${date})\n\n${notes}\n\n${changelog.slice(at)}`.trimEnd() + "\n";
}

/** What's merged, as a list: a merge has its pull request's title in its body, and a squash in its subject. */
export function draftNotes(commits: { subject: string; body: string }[]): string {
  return commits
    .map(({ subject, body }) => {
      const pr = /^Merge pull request #(\d+) /.exec(subject);
      const title = body.trim().split("\n")[0];
      return pr && title ? `- ${title} (#${pr[1]})` : `- ${subject}`;
    })
    .join("\n");
}

/**
 * The commit that brought a version's notes, going back from its tag (`commits`: newest first).
 * The tag can be on a later one, when another merge overtook the release: what that brought isn't in the notes.
 */
export function broughtNotes(commits: string[], changelogAt: (commit: string) => string, version: string): string {
  let found = commits[0];
  for (const commit of commits) {
    if (!notesFor(changelogAt(commit), version)) break;
    found = commit;
  }
  return found;
}

/** The refs that say what a version's tag is on. An annotated tag is an object of its own, and its commit is the second. */
const tagRefs = (version: string) => [`refs/tags/v${version}`, `refs/tags/v${version}^{}`];

/** The commit a version's tag is on, from what `git ls-remote` says of its `tagRefs`. */
export function taggedCommit(refs: string, version: string): string | undefined {
  const commits = new Map(refs.split("\n").map((line) => line.split("\t").reverse() as [string, string]));
  const [tag, commit] = tagRefs(version);
  return commits.get(commit) ?? commits.get(tag);
}

/** What's wrong with the files as they are, if anything. */
export function problems(read: (file: string) => string): string[] {
  const version = versionsIn(read(PACKAGE.file), PACKAGE.patterns)[0] ?? "";
  if (!parse(version)) return [`package.json's version must be three numbers, not "${version}"`];
  const found: string[] = [];
  for (const { file, patterns } of COPIES)
    for (const v of versionsIn(read(file), patterns))
      if (v !== version) found.push(`${file} has version ${v ?? "(none found)"}, but package.json has ${version}`);
  const notes = notesFor(read("CHANGELOG.md"), version);
  if (!notes) found.push(`CHANGELOG.md has no notes for ${version}`);
  else if (notes.includes(DRAFT)) found.push(`CHANGELOG.md's notes for ${version} are still a draft: edit them, and delete the line that says so`);
  return found;
}

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const write = (file: string, text: string) => writeFileSync(join(ROOT, file), text);
const run = (command: string, args: string[]) => execFileSync(command, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

function start(to: string) {
  const current = versionsIn(read(PACKAGE.file), PACKAGE.patterns)[0]!;
  const version = nextVersion(current, to);
  // Asked of GitHub: a fetch doesn't always bring tags.
  const tags = run("git", ["ls-remote", "origin", ...tagRefs(current), ...tagRefs(version)]);
  const released = taggedCommit(tags, current);
  if (!released) throw new Error(`${current} hasn't been released yet, so there's nothing to follow it. Merge it to main first.`);
  // CI takes a version that has a tag for one it has released, and would publish nothing.
  if (taggedCommit(tags, version)) throw new Error(`v${version} is already a tag on GitHub, so it can't be released again. Pick a later version.`);
  // Only the commits that changed the changelog: the notes came in with one of them.
  const changelogs = run("git", ["log", "--first-parent", "--format=%H", released, "--", "CHANGELOG.md"]).trim().split("\n");
  const since = broughtNotes(changelogs, (commit) => run("git", ["show", `${commit}:CHANGELOG.md`]), current);
  const log = run("git", ["log", "--first-parent", "--format=%s%x1f%b%x1e", `${since}..HEAD`]);
  const commits = log.split("\x1e").map((c) => c.trim()).filter(Boolean).map((c) => {
    const [subject, body = ""] = c.split("\x1f");
    return { subject, body };
  });
  if (!commits.length) throw new Error(`Nothing has been merged since ${current}`);

  // All of them before any is written: one that can't be changed leaves the rest as they were.
  const changed = [PACKAGE, ...COPIES].map(({ file, patterns }) => {
    try {
      return { file, text: withVersion(read(file), patterns, version) };
    } catch (err) {
      throw new Error(`Couldn't change the version in ${file}: ${(err as Error).message}`);
    }
  });
  for (const { file, text } of changed) write(file, text);
  write("CHANGELOG.md", withNotes(read("CHANGELOG.md"), version, new Date().toLocaleDateString("sv-SE"), `${DRAFT}\n\n${draftNotes(commits)}`));
  console.log(`${current} → ${version}. Its notes are drafted at the top of CHANGELOG.md: edit them, then open a pull request.`);

  // The hash covers package-lock.json, and so the version in it.
  try {
    const hash = run("nix", ["run", "nixpkgs#prefetch-npm-deps", "--", "package-lock.json"]).trim();
    if (!/^sha256-\S+$/.test(hash)) throw new Error(`unexpected answer: ${hash}`);
    write("flake.nix", read("flake.nix").replace(/(npmDepsHash = ")[^"]*/, (_, before: string) => before + hash));
  } catch (err) {
    console.warn(`Couldn't update npmDepsHash in flake.nix (${(err as Error).message.split("\n")[0]}). CI will say what to set it to.`);
  }
}

function main([command, ...args]: string[]) {
  if (command === "start" && args.length === 1) return start(args[0]);
  if (command === "check") {
    const found = problems(read);
    if (found.length) throw new Error(found.join("\n"));
    return;
  }
  if (command === "notes") {
    const version = versionsIn(read(PACKAGE.file), PACKAGE.patterns)[0]!;
    const notes = notesFor(read("CHANGELOG.md"), version);
    if (!notes) throw new Error(`CHANGELOG.md has no notes for ${version}`);
    return console.log(notes);
  }
  throw new Error("Usage: npm run release -- patch|minor|major|<version>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
