// Which static embedder ranks evidence turns best? For each answerable question, every user turn ranked by whole-turn
// cosine to the question, and the evidence user turns counted in the top k, per model. Scale-free (a ranking, no
// floor), so a model whose cosines run lower (blink-8M) isn't judged by potion's thresholds. Free.
//
//   (fetch blink-8M's config.json, tokenizer.json and model.safetensors from huggingface.co/minishlab/blink-8M into evals/data/models/blink-8M)
//   node --max-old-space-size=6144 --experimental-strip-types --no-warnings evals/loop/embedder-rank.ts [--split held-out] [--models potion-base-8M,blink-8M]

import { parseArgs } from "node:util";
import { cosine } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { loadEmbedder } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" }, models: { type: "string", default: "potion-base-8M,blink-8M" }, k: { type: "string", default: "5" } } });
const K = Number(values.k);
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
console.log(`# Embedder ranking, ${values.split}: ${questions.length} answerable questions, top ${K}\n`);
console.log("| Model | Evidence user turns in top k |\n| --- | ---: |");
for (const name of values.models!.split(",")) {
  const embed = loadEmbedder(name);
  let found = 0, total = 0;
  for (const q of questions) {
    const turns = q.sessions.flatMap((s) => s.turns.flatMap((t, i) => (t.role === "user" ? [{ key: `${s.id}#${i}`, text: t.content }] : [])));
    const evidence = new Set(q.evidence.turns.filter((k) => turns.some((t) => t.key === k)));
    if (!evidence.size) continue;
    total += evidence.size;
    const v = embed(q.question);
    found += turns.map((t) => ({ key: t.key, s: cosine(v, embed(t.text)) })).sort((a, b) => b.s - a.s).slice(0, K).filter((t) => evidence.has(t.key)).length;
  }
  console.log(`| ${name} | ${found} of ${total} (${((100 * found) / total).toFixed(1)}%) |`);
}
