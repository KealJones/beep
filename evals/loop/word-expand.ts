// Word expansion (profile.expandWords): the keyword search also counts index words a static embedder puts close to a
// query word ("siblings" → brother, sister), weighted by cosine. Real builder, all-evidence recall and packet size,
// over a few floor/k settings. Free, no model calls.
//
//   node --max-old-space-size=6144 --experimental-strip-types --no-warnings evals/loop/word-expand.ts [--split held-out]

import { parseArgs } from "node:util";
import { buildPacket, closeWords, contentWords, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const SETTINGS: (Profile["expandWords"] | undefined)[] = [undefined, { floor: 0.7, k: 3 }, { floor: 0.6, k: 5 }, { floor: 0.5, k: 5 }];

const sib = dev.find((q) => /siblings/i.test(q.question));
if (sib) {
  const embed = embedderFor(PROFILES.claude)!;
  const vocab = new Set(sib.sessions.flatMap((s) => s.turns.flatMap((t) => contentWords(t.content, PROFILES.claude.stemmer))));
  const terms = [...new Set(contentWords(sib.question, PROFILES.claude.stemmer))];
  console.log(`"${sib.question}" → terms ${terms.join(", ")}; close words at 0.6:`, [...closeWords(terms, vocab, { embed, floor: 0.6, k: 5 })].map(([w, s]) => `${w} ${s.toFixed(2)}`).join(", "), "\n");
}

console.log(`# Word expansion, ${values.split}: ${questions.length} answerable questions\n`);
console.log("| Profile | Setting | All evidence | Gained | Lost | Multi-session gained | Mean tokens |\n| --- | --- | ---: | ---: | ---: | ---: | ---: |");
for (const profile of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(profile);
  const base = questions.map((q) => packetRecall(q, buildPacket({ history: q.sessions, message: q.question, profile: { ...profile, expandWords: undefined }, currentSessionId: q.current, embed }), profile.segmentTokens).complete);
  for (const setting of SETTINGS) {
    let n = 0, gained = 0, lost = 0, multi = 0, tokens = 0;
    questions.forEach((q, i) => {
      const packet = buildPacket({ history: q.sessions, message: q.question, profile: { ...profile, expandWords: setting }, currentSessionId: q.current, embed });
      const c = packetRecall(q, packet, profile.segmentTokens).complete;
      n += Number(c), tokens += packet.tokens;
      if (c && !base[i]) gained++, (multi += Number(q.type === "multi-session"));
      if (!c && base[i]) lost++;
    });
    const label = setting ? `floor ${setting.floor}, k ${setting.k}` : "off";
    console.log(`| ${profile.name} | ${label} | ${((100 * n) / questions.length).toFixed(1)}% | ${gained} | ${lost} | ${multi} | ${Math.round(tokens / questions.length)} |`);
  }
}
