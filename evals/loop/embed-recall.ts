// Embedding recall (profile.embedRecall): does adding the user turns that read closest to the message by static-embedder
// cosine bring in evidence BM25 misses? "How many siblings do I have" shares no word with "I bought my sister a
// necklace". The real builder with embedRecall off and on, all-evidence recall and packet size. Free, no model calls.
//
//   node --max-old-space-size=8192 --experimental-strip-types --no-warnings evals/loop/embed-recall.ts [--split held-out]
//   (the embedder caches every turn it has seen, so held-out needs the bigger heap)
//
// How the settings were picked, on dev only (47 answerable questions, top k user turns not already in the packet):
// whole-turn cosine beat best-sentence cosine at every k on both profiles (sentence level brings in short off-topic
// lines); user turns beat all turns (assistant turns are long and read close to everything); k = 5. Of the turns it
// added, 4 were evidence and 231 weren't on claude; a 0.4 cosine floor kept all 4 and cut the rest to 103, and cut
// cross-history additions (A's question on B's history) from 130 to 44. potion-retrieval-32M ranked no better than
// the profiles' potion-base-8M at k = 5. Held-out (337 questions, no shared evidence with dev) checks the pick.

import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);

console.log(`# Embedding recall, ${values.split}: ${questions.length} answerable questions\n`);
console.log("| Profile | All evidence, off | All evidence, on | Gained | Lost | Multi-session gained | Mean tokens, off | Mean tokens, on |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const profile of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(profile);
  const off: Profile = { ...profile, embedRecall: undefined };
  let a = 0, b = 0, gained = 0, lost = 0, multi = 0, ta = 0, tb = 0;
  for (const [i, q] of questions.entries()) {
    if (i % 25 === 0) console.error(`${profile.name} ${i}/${questions.length}`);
    const build = (p: Profile) => buildPacket({ history: q.sessions, message: q.question, profile: p, currentSessionId: q.current, embed });
    const [x, y] = [build(off), build(profile)];
    const [cx, cy] = [packetRecall(q, x, profile.segmentTokens).complete, packetRecall(q, y, profile.segmentTokens).complete];
    a += Number(cx), b += Number(cy), ta += x.tokens, tb += y.tokens;
    if (cy && !cx) gained++, (multi += Number(q.type === "multi-session"));
    if (cx && !cy) lost++;
  }
  const pct = (n: number) => `${((100 * n) / questions.length).toFixed(1)}%`;
  console.log(`| ${profile.name} | ${pct(a)} | ${pct(b)} | ${gained} | ${lost} | ${multi} | ${Math.round(ta / questions.length)} | ${Math.round(tb / questions.length)} |`);
}
