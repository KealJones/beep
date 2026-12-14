// Writes a split's distinct user turns to evals/data/expansions/turns-<split>.jsonl ({h, text}), for the local
// expansion models (evals/scripts/expand-turns.py), which write expansions/<model>.jsonl back keyed by the same sha1.
//
//   node --max-old-space-size=4096 --experimental-strip-types --no-warnings evals/loop/dump-turns.ts [--split held-out]
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { headlineHeldOut } from "../src/cli.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const split = values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev;
const texts = [...new Set(split.flatMap((q) => q.sessions.flatMap((s) => s.turns.filter((t) => t.role === "user").map((t) => t.content))))];
const dir = join(import.meta.dirname, "../data/expansions");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `turns-${values.split}.jsonl`), texts.map((t) => JSON.stringify({ h: createHash("sha1").update(t).digest("hex"), text: t })).join("\n") + "\n");
console.log(`${texts.length} turns`);
