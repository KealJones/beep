// Query pieces (profile.queryPieces): does scoring meaning search by pieces of the message (overlapping word windows,
// no punctuation needed) find more evidence than the one averaged vector of the whole message? Voice transcripts have no
// reliable sentence ends, so the split can't lean on punctuation; the "no punctuation" rows ask the same questions with
// every punctuation mark removed. The real builder, all-evidence and readable recall on dev, then the should-be-empty
// tiers for the arms worth a look. Free, no model calls.
//
//   node --max-old-space-size=8192 --experimental-strip-types --no-warnings evals/loop/query-pieces.ts [--empty "sizes:blend,..."]

import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile } from "@beep/core";
import { askedAt } from "../src/arms.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { packetRecall, readableRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, scoreProfile, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { empty: { type: "string" }, profile: { type: "string" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const answerable = dev.filter((q) => q.evidence.turns.length);
// Voice-like: every punctuation mark gone, apostrophes inside words kept ("don't").
export const unpunctuate = (s: string) => s.replace(/(?<=\p{L})'(?=\p{L})/gu, "\u0000").replace(/\p{P}/gu, " ").replace(/\u0000/g, "'").replace(/\s+/g, " ").trim();
const voice = answerable.map((q) => ({ ...q, question: unpunctuate(q.question) }));

type Arm = { label: string; pieces?: { sizes: number[]; blend: number } };
const parseArm = (s: string): Arm => {
  const [sizes, blend] = s.split(":");
  return { label: s, pieces: { sizes: sizes!.split("/").map(Number), blend: Number(blend) } };
};
const ARMS: Arm[] = [{ label: "off" }, ...["3:0.5", "3:1", "5:0.5", "5:1", "8:0.5", "8:1", "3/6:0.5", "3/6:1", "4/8:0.3", "4/8:0.5", "4/8:1", "6/12:0.5"].map(parseArm)];

const profiles = (values.profile ? [values.profile] : ["claude", "smallLocal"]).map((k) => (PROFILES as Record<string, Profile>)[k]!);
const run = (qs: Question[], p: Profile) => {
  const embed = embedderFor(p);
  let whole = 0, readable = 0, tokens = 0;
  const got = new Set<string>();
  for (const q of qs) {
    const packet = buildPacket({ history: q.sessions, message: q.question, profile: p, currentSessionId: q.current, now: askedAt(q), embed });
    const r = packetRecall(q, packet, p.segmentTokens).complete;
    const rd = p.pointerGate > 0 ? readableRecall(q, packet, p) : r;
    whole += Number(r), readable += Number(rd), tokens += packet.tokens;
    if (rd) got.add(q.id);
  }
  return { whole, readable, tokens: Math.round(tokens / qs.length), got };
};

const pct = (n: number) => `${((100 * n) / answerable.length).toFixed(1)}%`;
if (!values.empty) {
  console.log(`# Query pieces, dev: ${answerable.length} answerable questions\n`);
  console.log("| Profile | Arm | Whole | Readable | Tokens | Gained / lost vs off | No punct. whole | No punct. readable | No punct. tokens | Gained / lost vs off |");
  console.log("| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |");
  for (const base of profiles) {
    let off: [ReturnType<typeof run>, ReturnType<typeof run>] | undefined;
    for (const arm of ARMS) {
      const p: Profile = { ...base, queryPieces: arm.pieces };
      const a = run(answerable, p), v = run(voice, p);
      off ??= [a, v];
      const diff = (x: ReturnType<typeof run>, o: ReturnType<typeof run>) => `+${[...x.got].filter((i) => !o.got.has(i)).length} / -${[...o.got].filter((i) => !x.got.has(i)).length}`;
      console.log(`| ${base.name} | ${arm.label} | ${pct(a.whole)} | ${pct(a.readable)} | ${a.tokens} | ${diff(a, off[0])} | ${pct(v.whole)} | ${pct(v.readable)} | ${v.tokens} | ${diff(v, off[1])} |`);
      console.error(`${base.name} ${arm.label} done`);
    }
  }
} else {
  const probes = buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) });
  const arms = [ARMS[0]!, ...values.empty.split(",").map(parseArm)];
  console.log("| Profile | Arm | t1 FI | t1t FI | t2 FI | t3 FI | t1 / t2 / t3 empty | Answerable precision |");
  console.log("| --- | --- | ---: | ---: | ---: | ---: | --- | ---: |");
  for (const base of profiles) {
    for (const arm of arms) {
      const tiers = scoreProfile(probes, { ...base, queryPieces: arm.pieces });
      const t = (name: string) => tiers.find((x) => x.tier.startsWith(name))!;
      const f = (n: string) => t(n).falseInclusions.toFixed(2);
      const e = (n: string) => `${(100 * t(n).emptyRate).toFixed(1)}`;
      const prec = t("answerable").precision;
      console.log(`| ${base.name} | ${arm.label} | ${f("tier1-")} | ${f("tier1t")} | ${f("tier2")} | ${f("tier3")} | ${e("tier1-")} / ${e("tier2")} / ${e("tier3")} | ${prec === null ? "n/a" : (100 * prec).toFixed(1) + "%"} |`);
      console.error(`${base.name} ${arm.label} done`);
    }
  }
}
