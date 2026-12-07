// The headline of the recall comment on pull requests (.github/workflows/recall.yml): did the packet get better or
// worse than the base? Reads two `eval recall` reports and compares each profile's "All evidence in packet", counted
// in questions, then the mean packet size.
//
//   node --experimental-strip-types scripts/recall-verdict.ts base.md pr.md
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface Row { all: number; tokens: number }

/** Each profile's row of "Each profile at its own settings" (not the BM25 or pointer rows), and the question count. */
export function readReport(md: string): { questions: number; profiles: Map<string, Row> } {
  const questions = Number(/(\d+) answerable questions/.exec(md)?.[1] ?? 0);
  const table = md.split("## Each profile at its own settings")[1]?.split("\n\n").find((b) => b.trim().startsWith("|")) ?? "";
  const [head, , ...rows] = table.trim().split("\n").map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
  const col = (name: string) => head?.indexOf(name) ?? -1;
  const num = (c = "") => Number(c.replace(/[,%]/g, ""));
  const profiles = new Map<string, Row>();
  for (const r of rows) if (r[0] && !r[0].includes(":")) profiles.set(r[0], { all: num(r[col("All evidence in packet")]), tokens: num(r[col("Mean packet tokens")]) });
  return { questions, profiles };
}

/** One line per profile and a verdict on top. A question is 100/questions percent, so changes are counted in questions. */
export function verdict(baseMd: string, prMd: string): string {
  const base = readReport(baseMd);
  const pr = readReport(prMd);
  const n = pr.questions || base.questions;
  const lines: string[] = [];
  let up = 0;
  let down = 0;
  let smaller = 0;
  let bigger = 0;
  for (const [name, b] of base.profiles) {
    const p = pr.profiles.get(name);
    if (!p) continue;
    const q = Math.round(((p.all - b.all) / 100) * n);
    const t = p.tokens - b.tokens;
    if (q > 0) up++;
    if (q < 0) down++;
    // Under 2% either way is the same packet.
    if (t < -b.tokens * 0.02) smaller++;
    if (t > b.tokens * 0.02) bigger++;
    const moved = q === 0 ? "same questions" : `${q > 0 ? "+" : ""}${q} question${Math.abs(q) === 1 ? "" : "s"}`;
    const size = t === 0 ? "same size" : `${t > 0 ? "+" : ""}${t.toLocaleString("en-US")} tokens`;
    lines.push(`| ${name} | ${b.all.toFixed(1)}% → ${p.all.toFixed(1)}% | ${moved} | ${b.tokens.toLocaleString("en-US")} → ${p.tokens.toLocaleString("en-US")} | ${size} |`);
  }
  const head =
    up && down ? "🟡 **Mixed:** one profile finds more, another finds less."
    : up ? "🟢 **Better:** the packet holds all the evidence for more questions."
    : down ? "🔴 **Worse:** the packet holds all the evidence for fewer questions."
    : smaller && !bigger ? "🟢 **Better:** same recall from smaller packets."
    : bigger && !smaller ? "🟡 **Bigger:** same recall, larger packets."
    : "⚪ **No change** in recall or packet size.";
  const noise = up || down ? ` One question is ${(100 / n).toFixed(1)}% here, so ±1 can be noise.` : "";
  return [
    `${head}${noise}`,
    "",
    "| Profile | All evidence in packet | Change | Mean packet tokens | Change |",
    "| --- | --- | --- | --- | --- |",
    ...lines,
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  console.log(verdict(readFileSync(process.argv[2]!, "utf8"), readFileSync(process.argv[3]!, "utf8")));
}
