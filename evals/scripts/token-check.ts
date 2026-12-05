// Where does the full arm's token count come from? Sends one BEAM conversation's full-context transcript to claude -p
// and prints what Claude Code reports next to our own count: once as a plain one-shot call with none of the harness in
// the way, then the way the full arm sends it (chat-sized turns of a saved session). Nothing is judged or saved.
//
//   node --experimental-strip-types evals/scripts/token-check.ts 100K 12 [--claude clause] [--plain-only] [--dry-run]
//
// Every stdin it sends is saved first, in evals/runs/token-check-<split>-<id>/, so you can read exactly what went in.
// --dry-run saves them and calls nothing.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { estimateTokens, PROFILES } from "@beep/core";
import { firstMessages, fullTokensFor } from "../src/arms.ts";
import { beamQuestions, loadBeamFile } from "../src/beam.ts";
import { claudeOnce, QUIET_ENV, since, transcriptTurns, type ClaudeResult, type Spent } from "../src/claude-cli.ts";

// As the full arm sends it (claude-cli.ts keeps its own copy unexported).
const NO_COMPACT = ["--autocompact", "1000k"];

const { values, positionals } = parseArgs({ allowPositionals: true, options: { claude: { type: "string", default: "claude" }, "plain-only": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false } } });
const [split = "100K", id = "12"] = positionals;
const READER = "claude-opus-5-5";
// A path to the binary runs from a temp folder, so make it absolute.
const bin = values.claude!.includes("/") ? resolve(values.claude!) : values.claude;
const c = loadBeamFile(join(import.meta.dirname, "..", "data", "beam", `${split}.jsonl`)).find((x) => String(x.conversation_id) === id);
if (!c) throw new Error(`no conversation ${id} in BEAM-${split}`);
const q = beamQuestions(c)[0]!;
const prefix = firstMessages("full", q, PROFILES.claude!, fullTokensFor(READER), []).cachePrefix!;
const raw = c.sessions.flatMap((s) => s.turns).reduce((n, t) => n + t.content.length, 0);

const k = (n: number) => `${Math.round(n / 1000).toLocaleString()}K`;
const prompt = (r: Spent) => r.usage.input + r.usage.cacheRead + r.usage.cacheWrite + r.usage.cacheWrite1h;
let before: Spent | undefined;
const show = (label: string, r: ClaudeResult) =>
  console.log(`  ${label}: prompt ${k(prompt(r))} tokens${before ? ` as Claude Code reports it, ${k(prompt(since(r, before)))} this call alone` : ""} (input ${k(r.usage.input)}, cache read ${k(r.usage.cacheRead)}, cache write ${k(r.usage.cacheWrite + r.usage.cacheWrite1h)}), output ${r.usage.output}, models ${Object.keys(r.models).join(", ") || "-"}`);
const out = join(import.meta.dirname, "..", "runs", `token-check-${split}-${id}`);
mkdirSync(out, { recursive: true });
let n = 0;
const run = async (label: string, args: string[], input: string, cwd: string) => {
  const file = join(out, `${String(++n).padStart(2, "0")}-${label.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}.txt`);
  writeFileSync(file, `# claude ${args.map((a) => (/\s/.test(a) || !a ? JSON.stringify(a) : a)).join(" ")}\n# stdin below, exactly as sent (${input.length.toLocaleString()} characters)\n\n${input}`);
  if (values["dry-run"]) {
    console.log(`  ${label}: saved, not sent (${file})`);
    return { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } } as ClaudeResult;
  }
  try {
    const r = await claudeOnce(args, { input, cwd, bin, env: QUIET_ENV });
    show(label, r);
    if (args.includes("--resume") || args.includes("--session-id")) before = r;
    return r;
  } catch (e) {
    console.log(`  ${label}: FAILED: ${String((e as Error).message).slice(0, 400)}`);
  }
};

console.log(`BEAM-${split} conversation ${id}: ${c.sessions.length} chats, ${raw.toLocaleString()} characters of turns`);
console.log(`  full-arm transcript: ${prefix.length.toLocaleString()} characters, ~${k(estimateTokens(prefix))} tokens by Beep's estimate (3.5 characters a token)`);

const SYSTEM = "Reply with the single word OK.";
const base = ["-p", "--output-format", "json", "--model", READER, "--system-prompt", SYSTEM, "--tools", "", "--strict-mcp-config"];
const cwd = () => realpathSync(mkdtempSync(join(tmpdir(), "beep-token-check-")));

console.log("\n1. Plain one-shot claude -p, the transcript once on stdin:");
await run("one shot", [...base, "--no-session-persistence"], `${prefix}\n\nReply OK.`, cwd());

if (!values["plain-only"]) {
  const turns = transcriptTurns(prefix);
  console.log(`\n2. As the full arm sends it: ${turns.length} turn(s) of a saved session, then one fork:`);
  const dir = cwd();
  const session = randomUUID();
  for (const [i, t] of turns.entries()) {
    const r = await run(`turn ${i + 1}/${turns.length} (${k(estimateTokens(t))} est.)`, [...base, ...(i ? ["--resume", session] : ["--session-id", session]), ...NO_COMPACT], `${t}\n\nReply OK.`, dir);
    if (!r) break;
  }
  await run("fork with a question", [...base, "--resume", session, "--fork-session", "--no-session-persistence", ...NO_COMPACT], "Reply OK.", dir);
}
console.log(`\nEverything sent is in ${out}.`);
console.log("A prompt near the estimate means one copy; near twice it means the transcript went in twice. A resumed session reports Claude Code's running total; \"this call alone\" subtracts the call before.");
