// Bad-query set: the packet's prefetched search_history call runs with a query that misses the evidence (paraphrased
// away, a wrong or misspelled name, too vague), while the evidence is still findable. A reader that judges the query
// and searches again gets it right. The cases are dev LongMemEval questions with the message rewritten; the packet arm
// sends them through core's messagePrompt exactly as the app would, so the bad query is the app's own query for that
// message, not one swapped in.

import { readFileSync } from "node:fs";
import { splitTurn, type Profile } from "@beep/core";
import { firstMessages } from "./arms.ts";
import type { Question } from "./longmemeval.ts";
import type { Answer } from "./run.ts";

export type BadQueryKind = "paraphrased" | "wrong-entity" | "vague";

export interface BadQueryCase {
  id: string;
  /** The LongMemEval question it rewrites; its history, evidence and gold answer carry over. */
  question: string;
  kind: BadQueryKind;
  /** What the user says instead of the original question. */
  message: string;
}

/** The suffix on a control question's id: the original question, so the bad query's cost shows on the same history. */
export const CONTROL = "~original";

export function loadCases(path: string): BadQueryCase[] {
  return (JSON.parse(readFileSync(path, "utf8")) as { cases: BadQueryCase[] }).cases;
}

/**
 * One question per case, asking `message` on the original's history, judged against the original question and answer.
 * With `controls`, also each original question once, so a run pairs every bad query with the good one.
 */
export function badQueryQuestions(all: Question[], cases: BadQueryCase[], controls = true): BadQueryQuestion[] {
  const byId = new Map(all.map((q) => [q.id, q]));
  const out: BadQueryQuestion[] = [];
  for (const c of cases) {
    const q = byId.get(c.question);
    if (!q) throw new Error(`Bad-query case ${c.id}: no LongMemEval question ${c.question}`);
    out.push({ ...q, id: c.id, kind: c.kind, question: c.message, judgeQuestion: q.question });
  }
  if (controls) for (const id of new Set(cases.map((c) => c.question))) out.push({ ...byId.get(id)!, id: `${id}${CONTROL}`, kind: "original" });
  return out;
}

export interface BadQueryQuestion extends Question {
  kind: BadQueryKind | "original";
}

/** Every evidence turn is whole in the text (every piece of a long one), as packet recall counts it. */
export function holdsEvidence(q: Question, text: string, segmentTokens: number): boolean {
  return pieces(q, segmentTokens).every((ps) => ps.every((p) => text.includes(p)));
}

/** No piece of any evidence turn is in the text. */
export function missesEvidence(q: Question, text: string, segmentTokens: number): boolean {
  return pieces(q, segmentTokens).every((ps) => !ps.some((p) => text.includes(p)));
}

function pieces(q: Question, segmentTokens: number): string[][] {
  return q.evidence.turns.map((key) => {
    const at = key.lastIndexOf("#");
    const content = q.sessions.find((s) => s.id === key.slice(0, at))?.turns[Number(key.slice(at + 1))]?.content ?? "";
    return splitTurn(content, segmentTokens);
  });
}

export interface CaseCheck {
  id: string;
  kind: BadQueryKind | "original";
  /** The query the packet ran for the message: what the reader sees it searched for. */
  prefetchQuery: string;
  /** The prefetched result, and everything else the reader was handed, holds no piece of the evidence. */
  misses: boolean;
  /** The original question, run through the same search, brings all the evidence back. */
  findable: boolean;
}

/** Free: no model. Each case must miss with its own message and be findable with the original question. */
export function checkCases(questions: BadQueryQuestion[], profile: Profile): CaseCheck[] {
  return questions.map((q) => {
    const { messages, search } = firstMessages("packet", q, profile);
    const blocks = messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content));
    const call = blocks.find((b) => b.type === "tool_use");
    // Everything the reader is handed: the packet block, the message and the prefetched result.
    const sent = blocks.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? String(b.content) : "")).join("\n");
    return {
      id: q.id,
      kind: q.kind,
      // In the block form (#49's default) the packet's search runs on the message itself, with no call to show it.
      prefetchQuery: call ? String((call.input as { query?: string }).query ?? "") : q.question,
      misses: missesEvidence(q, sent, profile.segmentTokens),
      findable: holdsEvidence(q, search!(q.judgeQuestion ?? q.question), profile.segmentTokens),
    };
  });
}

/**
 * The bad-query summary, from a run's answers: per kind, how often the reader passed, searched again, and found the
 * evidence with a search of its own (its queries rerun through the same per-question search, so it's free and exact).
 */
export function badQueryTable(answers: Answer[], questions: BadQueryQuestion[], profile: Profile): string {
  const byId = new Map(questions.map((q) => [q.id, q]));
  const groups = new Map<string, { n: number; pass: number; searched: number; refound: number; passSearched: number }>();
  for (const a of answers.filter((a) => a.arm === "packet" && !a.outage)) {
    const q = byId.get(a.questionId);
    if (!q) continue;
    const kind = q.kind === "original" ? "original (control)" : q.kind;
    const g = groups.get(kind) ?? { n: 0, pass: 0, searched: 0, refound: 0, passSearched: 0 };
    const { search } = firstMessages("packet", q, profile);
    const searched = (a.queries ?? []).length > 0;
    g.n++;
    g.pass += a.pass ? 1 : 0;
    g.searched += searched ? 1 : 0;
    g.refound += (a.queries ?? []).some((query) => holdsEvidence(q, search!(query), profile.segmentTokens)) ? 1 : 0;
    g.passSearched += searched && a.pass ? 1 : 0;
    groups.set(kind, g);
  }
  const pct = (x: number, n: number) => (n ? `${((x / n) * 100).toFixed(0)}%` : "-");
  return [
    "| Kind | Answers | Passed | Searched again | A search of its own found the evidence | Passed, of those that searched |",
    "| --- | --- | --- | --- | --- | --- |",
    ...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([kind, g]) => `| ${kind} | ${g.n} | ${pct(g.pass, g.n)} | ${pct(g.searched, g.n)} | ${pct(g.refound, g.n)} | ${pct(g.passSearched, g.searched)} |`),
  ].join("\n");
}
