// About-you lines (profile.about): what they add to the packet, free, no model calls.
// - Evidence reach: an evidence turn counts when it's whole in the packet (the usual all-evidence test) or when one of
//   its sentences is an about-you line. Lenient on purpose: a line can carry the fact without the whole turn; the paid
//   answer eval is the real judge.
// - Junk: question A asked on question B's history, where nothing should match; the about-you lines that still come in.
//
//   node --max-old-space-size=6144 --experimental-strip-types --no-warnings evals/loop/about.ts [--split held-out]

import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" }, about: { type: "string" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const key = (sid: string, t: number) => `${sid}#${t}`;

function reach(q: Question, profile: Profile, embed: ReturnType<typeof embedderFor>) {
  const packet = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, embed });
  const lines = new Set(packet.about.map((l) => key(l.from.sessionId, l.from.turn)));
  const whole = packetRecall(q, packet, profile.segmentTokens).complete;
  const inSegment = (k: string) => {
    const at = k.lastIndexOf("#");
    const [sid, t] = [k.slice(0, at), Number(k.slice(at + 1))];
    return packet.segments.some((s) => s.sessionId === sid && t >= s.start && t <= s.end);
  };
  const touched = q.evidence.turns.filter((k) => lines.has(k) || inSegment(k));
  return { whole, reached: touched.length === q.evidence.turns.length, tokens: packet.tokens, lines: packet.about.length };
}

const about = values.about ? JSON.parse(values.about) : undefined;
console.log(`# About-you lines, ${values.split}: ${questions.length} answerable questions${about ? `, setting ${values.about}` : ""}\n`);
console.log("| Profile | Arm | All evidence whole | Evidence reached | Multi-session reached | Temporal reached | Mean tokens | Lines | Junk lines, cross-history |");
console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const base of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(base);
  const on: Profile = { ...base, about: about ?? base.about ?? { tokens: base.packetTokens >= 8000 ? 600 : 250, minP: 0.5, expand: { floor: 0.6, k: 5 } } };
  for (const [arm, profile] of [["off", { ...base, about: undefined }], ["on", on]] as [string, Profile][]) {
    const rows = questions.map((q, i) => (i % 25 === 0 && console.error(`${base.name} ${arm} ${i}/${questions.length} ${new Date().toISOString().slice(11, 19)}`), { q, ...reach(q, profile, embed) }));
    const share = (f: (r: (typeof rows)[number]) => boolean, sub = rows) => `${sub.filter(f).length}/${sub.length}`;
    const multi = rows.filter((r) => r.q.type === "multi-session");
    const temporal = rows.filter((r) => r.q.type === "temporal-reasoning");
    const junk = questions.reduce((a, q, i) => {
      const b = questions[(i + 1) % questions.length]!;
      return a + buildPacket({ history: b.sessions, message: q.question, profile, currentSessionId: b.current, embed }).about.length;
    }, 0);
    console.log(`| ${base.name} | ${arm} | ${share((r) => r.whole)} | ${share((r) => r.reached)} | ${share((r) => r.reached, multi)} | ${share((r) => r.reached, temporal)} | ${Math.round(rows.reduce((a, r) => a + r.tokens, 0) / rows.length)} | ${(rows.reduce((a, r) => a + r.lines, 0) / rows.length).toFixed(1)} | ${(junk / questions.length).toFixed(1)} |`);
  }
}
