// Packet lab: many builder variants on one question set, one line each, free (no model calls). Each variant is the claude
// profile with some fields overridden, so whatever wins is already a profile setting the web chat and CLI run too.
//
//   node --experimental-strip-types evals/loop/packet-lab.ts [--data file] [--half A|B|all] [--variants variants.json] [--tiers] [--json out.json]
//
// --data defaults to the LongMemEval_S dev slice; any other file (an own-chat set from chat-questions.ts) runs whole.
// --half splits an own-chat set by chat, so settings tuned on A can be checked on B. --tiers also runs the should-be-empty
// probes (empty-rate.ts) and reports false inclusions: the "rather nothing than wrong" side.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildPacket, contentWords, PROFILES, type Profile } from "@beep/core";
import { attachGists } from "../src/gists.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, runProbe, summarize } from "./empty-rate.ts";

export interface Variant {
  name: string;
  profile?: Partial<Profile>;
}

/** Stable half: A or B by a string hash of a key (the chat's own id, so all of one chat's questions land together). */
export function halfOf(key: string): "A" | "B" {
  let h = 2166136261;
  for (const c of key) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  // The low bit of an FNV product only tracks the parity of the characters, so the half comes from a high bit.
  return h >>> 31 ? "B" : "A";
}

export interface LabRow {
  name: string;
  questions: number;
  complete: number;
  withPointers: number;
  meanTokens: number;
  byKind: Record<string, [number, number]>;
  /** Own chats only: questions whose every quote (the words that answer it) is in the packet text. */
  quotes?: number;
  /** Every evidence turn lies inside a retrieved unit, whatever the unit shows (raw turns or notes). */
  units: number;
  /** At least ANSWER_SHARE of the gold answer's content words are in the packet text: the check that works for notes too. */
  answers: number;
  /** Mean non-evidence units per probe, by tier; only with --tiers. */
  fi?: Record<string, number>;
  /** Share of off-history prompts (tier 1) with nothing retrieved. */
  tier1Empty?: number;
}

const ANSWER_SHARE = 0.75;
const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export function runVariant(questions: Question[], v: Variant, probes?: ReturnType<typeof buildProbes>, quotes?: Map<string, string[]>): LabRow {
  const profile: Profile = { ...PROFILES.claude, ...v.profile, name: v.name } as Profile;
  const embed = embedderFor(profile);
  const answerable = questions.filter((q) => !q.abstention);
  let complete = 0, withPointers = 0, tokens = 0, quoted = 0, units = 0, answers = 0;
  const byKind: Record<string, [number, number]> = {};
  for (const q of answerable) {
    const packet = buildPacket({ history: q.sessions, message: q.question, profile, embed });
    const r = packetRecall(q, packet, profile.segmentTokens);
    complete += +r.complete;
    withPointers += +r.completeWithPointers;
    tokens += packet.tokens;
    units += +q.evidence.turns.every((key) => {
      const at = key.lastIndexOf("#"), sid = key.slice(0, at), t = Number(key.slice(at + 1));
      return packet.segments.some((s) => s.sessionId === sid && t >= s.start && t <= s.end);
    });
    const want = new Set(contentWords(q.answer));
    const have = new Set(contentWords(packet.text));
    answers += +(want.size > 0 && [...want].filter((w) => have.has(w)).length >= ANSWER_SHARE * want.size);
    const qs = quotes?.get(q.id);
    if (qs?.length) {
      const text = squash(packet.text);
      quoted += +qs.every((x) => text.includes(squash(x)));
    }
    const kind = (q as Question & { kind?: string }).kind ?? q.type;
    const k = (byKind[kind] ??= [0, 0]);
    k[0] += +r.complete;
    k[1]++;
  }
  const row: LabRow = { name: v.name, questions: answerable.length, complete, withPointers, units, answers, meanTokens: Math.round(tokens / (answerable.length || 1)), byKind, ...(quotes ? { quotes: quoted } : {}) };
  if (probes) {
    const tiers = summarize(probes.map((p) => runProbe(p, profile)));
    row.fi = Object.fromEntries(tiers.filter((t) => t.tier !== "answerable").map((t) => [t.tier, Number(t.falseInclusions.toFixed(2))]));
    row.tier1Empty = tiers.find((t) => t.tier === "tier1-off-history")?.emptyRate;
  }
  return row;
}

const pct = (a: number, n: number) => `${((100 * a) / (n || 1)).toFixed(1)}%`;

export function formatRows(rows: LabRow[]): string {
  const tiers = [...new Set(rows.flatMap((r) => Object.keys(r.fi ?? {})))];
  const short = (t: string) => t.replace(/-.*/, "");
  const quoteCol = rows[0]?.quotes !== undefined;
  const head = ["variant", "all evidence", ...(quoteCol ? ["quotes found"] : []), "evidence units", "answer words", "+pointers", "mean tokens", ...tiers.map((t) => `FI ${short(t)}`), ...(rows[0]?.tier1Empty !== undefined ? ["tier1 empty"] : [])];
  const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (const r of rows) {
    const cells = [r.name, `${r.complete}/${r.questions} ${pct(r.complete, r.questions)}`, ...(quoteCol ? [`${r.quotes}/${r.questions} ${pct(r.quotes!, r.questions)}`] : []), `${r.units} ${pct(r.units, r.questions)}`, `${r.answers} ${pct(r.answers, r.questions)}`, pct(r.withPointers, r.questions), String(r.meanTokens), ...tiers.map((t) => String(r.fi?.[t] ?? "")), ...(r.tier1Empty !== undefined ? [pct(r.tier1Empty, 1)] : [])];
    lines.push(`| ${cells.join(" | ")} |`);
  }
  const kinds = [...new Set(rows.flatMap((r) => Object.keys(r.byKind)))].sort();
  lines.push("", `| variant | ${kinds.join(" | ")} |`, `| --- | ${kinds.map(() => "---").join(" | ")} |`);
  for (const r of rows) lines.push(`| ${r.name} | ${kinds.map((k) => (r.byKind[k] ? `${r.byKind[k]![0]}/${r.byKind[k]![1]}` : "")).join(" | ")} |`);
  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const { values } = parseArgs({
    options: { data: { type: "string" }, half: { type: "string", default: "all" }, variants: { type: "string" }, tiers: { type: "boolean", default: false }, json: { type: "string" }, gists: { type: "string" }, "tier1-histories": { type: "string", default: "8" } },
  });
  const raw = values.data ? JSON.parse(readFileSync(values.data, "utf8")) as { question_id: string; beep_kind?: string; beep_quotes?: string[]; haystack_session_ids: string[] }[] : undefined;
  let questions = values.data ? loadLongMemEval(values.data) : devQuestions(loadLongMemEval(DATA));
  if (raw) {
    const kinds = new Map(raw.map((r) => [r.question_id, r.beep_kind]));
    for (const q of questions) (q as Question & { kind?: string }).kind = kinds.get(q.id) ?? q.type;
  }
  // Loaded sessions get opaque ids, so a chat's own id comes from the raw file; LongMemEval questions split by question id.
  const chatOf = new Map(raw?.map((r) => [r.question_id, r.haystack_session_ids[0]!]));
  if (values.half !== "all") questions = questions.filter((q) => halfOf(chatOf.get(q.id) ?? q.id) === values.half);
  if (values.gists) {
    const notes = new Map(readFileSync(values.gists, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string; notes: string }).map((n) => [n.id, n.notes]));
    console.error(`gists attached to ${questions.reduce((a, q) => a + attachGists(q.sessions, notes), 0)} exchanges`);
  }
  const quotes = raw?.some((r) => r.beep_quotes) ? new Map(raw.map((r) => [r.question_id, r.beep_quotes ?? []])) : undefined;
  const variants: Variant[] = values.variants ? JSON.parse(readFileSync(values.variants, "utf8")) : [{ name: "claude" }];
  const probes = values.tiers ? buildProbes(questions, loadTier1(), { tier1Histories: Number(values["tier1-histories"]) }) : undefined;
  const rows: LabRow[] = [];
  for (const v of variants) {
    const t = Date.now();
    rows.push(runVariant(questions, v, probes, quotes));
    console.error(`${v.name}: ${rows.at(-1)!.complete}/${rows.at(-1)!.questions} in ${((Date.now() - t) / 1000).toFixed(0)}s`);
  }
  if (values.json) writeFileSync(values.json, JSON.stringify(rows, null, 2));
  console.log(formatRows(rows));
}
