// Compares parity-real.json with parity-browser.json case by case (by each case's `kind`, see cases.mjs) and writes
// apps/web/test/results/parity.md. Exits 1 when a case run on both sides differs.
//   node apps/web/test/parity/compare.mjs
import fs from "node:fs";
import path from "node:path";
import { FIXTURE, REPOS } from "./cases.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const dir = path.join(here, "../results");
const load = (f) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) : { repos: {} });
const real = load("parity-real.json");
const browser = load("parity-browser.json");

/** tsc's diagnostics: `file(line,col): error TSxxxx` (and location-less `error TSxxxx`), sorted. */
const diags = (s) => [...s.matchAll(/^(?:(\S.*?)\((\d+),(\d+)\): )?error (TS\d+)/gm)].map((m) => (m[1] ? `${m[1]}(${m[2]},${m[3]}) ${m[4]}` : m[4])).sort();
/** node --test's footer counts and the names of failing tests (TAP when piped, the spec reporter's ℹ/✖ otherwise). */
const tap = (s) => {
  const n = (k) => Number(new RegExp(`^(?:#|ℹ) ${k} (\\d+)`, "m").exec(s)?.[1] ?? NaN);
  const failing = [...s.matchAll(/^\s*not ok \d+ - (.*?)(?: #.*)?$/gm), ...s.matchAll(/^\s*✖ (.*?) \([\d.]+m?s\)$/gm)].map((m) => m[1]);
  return { tests: n("tests"), pass: n("pass"), fail: n("fail"), skipped: n("skipped"), failing: [...new Set(failing)].sort() };
};
const blankHash = (p) => p.replace(/[-.][A-Za-z0-9_-]{8,}(?=\.\w+$)/, "-HASH");
const files = (c) => (c.files ?? []).map((f) => `${blankHash(f.path)} ${f.size}`).sort();
const gitOut = (s) => s.replace(/\b[0-9a-f]{7,40}\b/g, "SHA");

function summary(kind, c) {
  if (!c) return "not run";
  const head = `exit ${c.exit}`;
  if (kind === "tsc") {
    const d = diags(c.stdout + c.stderr);
    return `${head}, ${d.length ? `${d.length} diagnostic${d.length === 1 ? "" : "s"} (${[...new Set(d.map((x) => x.split(" ").pop()))].join(", ")})` : "no diagnostics"}`;
  }
  if (kind === "test") {
    const t = tap(c.stdout);
    return `${head}, ${t.tests} tests, ${t.pass} pass${t.fail ? `, ${t.fail} fail` : ""}${t.skipped ? `, ${t.skipped} skipped` : ""}`;
  }
  if (kind === "files") return `${head}, ${(c.files ?? []).length} files`;
  if (kind === "out") {
    const n = c.stdout.split("\n").filter(Boolean).length;
    return `${head}, ${n} line${n === 1 ? "" : "s"} of stdout`;
  }
  return head;
}

function same(kind, a, b) {
  if (a.exit !== b.exit) return false;
  const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  if (kind === "tsc") return eq(diags(a.stdout + a.stderr), diags(b.stdout + b.stderr));
  if (kind === "test") return eq(tap(a.stdout), tap(b.stdout));
  if (kind === "files") return eq(files(a), files(b));
  if (kind === "git") return gitOut(a.stdout) === gitOut(b.stdout);
  if (kind === "out") return a.stdout === b.stdout;
  return true;
}

const rows = [];
let bad = 0;
for (const r of [...REPOS, { ...FIXTURE, sha: "fixture" }]) {
  const at = r.sha === "fixture" ? `${r.name} (fixture)` : `${r.name} @ ${r.sha.slice(0, 7)}`;
  for (const c of r.cases) {
    const a = real.repos[r.name]?.sha === r.sha ? real.repos[r.name].cases[c.id] : undefined;
    const b = browser.repos[r.name]?.sha === r.sha ? browser.repos[r.name].cases[c.id] : undefined;
    const verdict = !a || !b ? "not run" : same(c.kind, a, b) ? "same" : "differs";
    if (verdict === "differs") bad++;
    rows.push(`| ${at} | \`${c.id}\` | ${summary(c.kind, a)} | ${summary(c.kind, b)} | ${verdict} |`);
  }
}
const md = `# Parity: real Node vs the browser shell

Each command on each repo at a fixed commit (test/parity/cases.mjs), run with real node/npm/npx after a real \`npm ci\`
(real.mjs, ${real.node ?? "?"}, npm ${real.npm ?? "?"}) and in Beep's browser shell with no node_modules (browser.mjs,
${browser.chrome ?? "?"}). "same" means the same exit code and, by kind: the same tsc diagnostics (file, line, column,
code), the same test counts and failing names, the same output files and sizes, or the same output.

| Repo | Command | Real Node | Browser shell | |
| --- | --- | --- | --- | --- |
${rows.join("\n")}
`;
fs.writeFileSync(path.join(dir, "parity.md"), md);
console.log(md);
process.exitCode = bad ? 1 : 0;
