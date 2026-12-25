// The one comment a pull request's preview keeps up to date: the link, and the screens that look different from the live
// site, before and after. Run by pr-preview.yml: preview-comment.ts <changed.json> <pull request number> → the comment's text.
import { existsSync, readFileSync } from "node:fs";

export const MARK = "<!-- beep-preview -->";
export interface Change { file: string; screen: string; look: string; isNew: boolean }
/** More than this many screens, and the rest are only links. */
const SHOWN = 12;

export function previewComment(all: readonly Change[] | undefined, pr: string, version = ""): string {
  // The list comes from the job that ran the pull request's code, so only plain names go in the comment.
  const changed = all?.filter((c) => [c.file, c.screen, c.look].every((s) => /^[a-z0-9.-]+$/.test(s)));
  const at = `https://kealjones.com/beep/pr-preview/pr-${pr}`;
  const img = (file: string, before = false) => `<img width="320" src="${at}/shots/${before ? "before/" : ""}${file}?${version}">`;
  const out = [MARK, `**[Open the preview](${at}/)**: live a minute or two after each push.`, ""];
  if (!changed) return [...out, "The pictures of its screens couldn't be taken this time."].join("\n");
  if (changed.length && changed.every((c) => c.isNew)) return [...out, `The live site has no pictures to compare with yet. This version's: ${changed.map((c) => `[${c.screen}, ${c.look}](${at}/shots/${c.file})`).join(", ")}`].join("\n");
  if (!changed.length) return [...out, "No screen looks different from the live site."].join("\n");
  // Light themes are shown; dark ones are a link, since they usually change together.
  const show = changed.filter((c) => c.look.endsWith("light"));
  out.push(`**${changed.length} ${changed.length === 1 ? "picture looks" : "pictures look"} different from the live site.**`, "", "| Screen | Live now | This pull request |", "| --- | --- | --- |");
  for (const c of show.slice(0, SHOWN)) out.push(`| ${c.screen}<br>${c.look} | ${c.isNew ? "(new)" : img(c.file, true)} | ${img(c.file)} |`);
  const rest = [...show.slice(SHOWN), ...changed.filter((c) => !c.look.endsWith("light"))];
  if (rest.length) out.push("", `Also different: ${rest.map((c) => `[${c.screen}, ${c.look}](${at}/shots/${c.file})`).join(", ")}`);
  return out.join("\n");
}

if (import.meta.main) console.log(previewComment(existsSync(process.argv[2]!) ? JSON.parse(readFileSync(process.argv[2]!, "utf8")) : undefined, process.argv[3]!, process.env.GITHUB_SHA?.slice(0, 7)));
