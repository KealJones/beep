// The release a commit on main gets (.github/workflows/release.yml), and the version the web build shows (pages.yml).
// Releases are git tags: the next one is the newest vX.Y.Z tag with its patch bumped, unless packages/core/package.json
// says a higher version, which is how a minor or major bump happens (edit it to 0.3.0 and the next merge is v0.3.0).
// Notes are that version's section of CHANGELOG.md when it has one, otherwise the commits since the last release.
//
//   node --experimental-strip-types scripts/release.ts          # for $GITHUB_OUTPUT: version=… and previous=…, nothing if HEAD is released
//   node --experimental-strip-types scripts/release.ts notes    # the release notes, as markdown
//   node --experimental-strip-types scripts/release.ts current  # the version this commit has or will get, for the build
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const parse = (v: string) => v.replace(/^v/, "").split(".").map(Number);
const cmp = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

/** The version after `tags` (any vX.Y.Z tags), or `floor` when that's higher. */
export function nextVersion(tags: string[], floor: string): { version: string; previous: string } {
  const last = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t)).map(parse).sort(cmp).at(-1) ?? [0, 0, 0];
  const next = cmp(parse(floor), last) > 0 ? parse(floor) : [last[0]!, last[1]!, last[2]! + 1];
  return { version: next.join("."), previous: tags.length ? `v${last.join(".")}` : "" };
}

/** CHANGELOG.md's section for `version` ("## 0.2.0 (…)" up to the next "## "), or "". */
export function changelogSection(changelog: string, version: string): string {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${version} `) || l === `## ${version}`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const sh = (c: string) => execSync(c, { encoding: "utf8" }).trim();
  const tags = sh("git tag -l 'v*'").split("\n").filter(Boolean);
  const own = sh("git tag --points-at HEAD -l 'v*'").split("\n").find(Boolean);
  const { version, previous } = nextVersion(tags, JSON.parse(readFileSync("packages/core/package.json", "utf8")).version);
  const mode = process.argv[2];
  if (mode === "current") console.log(own ? own.slice(1) : version);
  else if (mode === "notes") {
    const section = changelogSection(readFileSync("CHANGELOG.md", "utf8"), version);
    const commits = sh(`git log ${previous ? `${previous}..HEAD` : "HEAD"} --no-merges --format='- %s'`);
    console.log(section || commits || "- Small fixes.");
  } else if (!own) console.log(`version=${version}\nprevious=${previous}`);
}
