// LoCoMo conv-26 as the MemoryTax paper ran it (Peng, arXiv 2610.29823): one conversation of 419 turns over 19 sessions
// between two people, Caroline and Melanie, and its 152 non-adversarial questions (single-hop 70, multi-hop 32,
// temporal 37, open-domain 13; the adversarial category is left out, as Mem0's evaluation does). Photo turns keep their
// caption, as the paper's agents (Pi, Codex, Claude Code) had it in the file they read, so every method here sees the
// same conversation. (The paper's memory methods got text only; 64 of the 152 questions have evidence in a photo turn.)
//
// Both people are the user here: Beep's memory is about the person it talks to, and in LoCoMo the questions are about
// both, so each turn is a user turn that opens with the speaker's name. Every question starts a fresh chat after the
// last session, with the whole conversation as history.

import { readFileSync } from "node:fs";
import type { Session } from "@beep/core";
import type { Question } from "./longmemeval.ts";

interface RawTurn {
  speaker: string;
  dia_id: string;
  text: string;
  blip_caption?: string;
}
interface RawQa {
  question: string;
  answer?: string | number;
  evidence: string[];
  category: number;
}
interface RawSample {
  sample_id: string;
  conversation: Record<string, unknown> & { speaker_a: string; speaker_b: string };
  qa: RawQa[];
}

/** LoCoMo's categories, by the names the paper uses. 5 (adversarial) isn't scored. */
export const LOCOMO_TYPES: Record<number, string> = { 1: "locomo-multi-hop", 2: "locomo-temporal", 3: "locomo-open-domain", 4: "locomo-single-hop" };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "1:56 pm on 8 May, 2023" → "2023/05/08 (Mon) 13:56", the LongMemEval date shape the packet and the reader expect. */
export function locomoDate(raw: string): string {
  const m = /^(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/i.exec(raw.trim());
  if (!m) throw new Error(`Unreadable LoCoMo date: ${raw}`);
  const [, h, min, ampm, day, month, year] = m;
  const mon = MONTHS.indexOf(month!.toLowerCase());
  if (mon < 0) throw new Error(`Unreadable LoCoMo month: ${raw}`);
  const hour = (Number(h) % 12) + (ampm!.toLowerCase() === "pm" ? 12 : 0);
  const weekday = DAYS[new Date(Date.UTC(Number(year), mon, Number(day))).getUTCDay()];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}/${pad(mon + 1)}/${pad(Number(day))} (${weekday}) ${pad(hour)}:${min}`;
}

export function loadLocomo(path: string, sampleId = "conv-26"): Question[] {
  const sample = (JSON.parse(readFileSync(path, "utf8")) as RawSample[]).find((s) => s.sample_id === sampleId);
  if (!sample) throw new Error(`No ${sampleId} in ${path}`);
  return fromSample(sample);
}

/**
 * All ten LoCoMo conversations as one history, sessions in date order, about 210K tokens: past a 200K window, so a
 * chat app compacts it. Three conversations have a John (41, 43, 47); 43's and 47's become Liam and Noah, in the
 * turns, questions and answers, so a "John" question has one right answer. Every question is asked after the last
 * session, with the whole merged history.
 */
export function loadLocomoAll(path: string): Question[] {
  const RENAME: Record<string, string> = { "conv-43": "Liam", "conv-47": "Noah" };
  const samples = (JSON.parse(readFileSync(path, "utf8")) as RawSample[]).map((s) => {
    const to = RENAME[s.sample_id];
    return to ? (JSON.parse(JSON.stringify(s).replace(/\bJohn\b/g, to)) as RawSample) : s;
  });
  const each = samples.map(fromSample);
  const sessions = each.flatMap((qs) => qs[0]!.sessions).sort((a, b) => a.date!.localeCompare(b.date!));
  const asked = sessions.at(-1)!.date!;
  return each.flat().map((q) => ({ ...q, sessions, date: asked, historyKey: "locomo-all" }));
}

function fromSample(sample: RawSample): Question[] {
  const sampleId = sample.sample_id;
  const conv = sample.conversation;
  const numbers = Object.keys(conv)
    .map((k) => /^session_(\d+)$/.exec(k)?.[1])
    .filter((n): n is string => !!n)
    .map(Number)
    .sort((a, b) => a - b);
  const turnOf = new Map<string, string>();
  const sessions: Session[] = numbers.map((n) => {
    const id = `${sampleId}-s${n}`;
    const turns = (conv[`session_${n}`] as RawTurn[]).map((t, i) => {
      turnOf.set(t.dia_id, `${id}#${i}`);
      return { role: "user" as const, content: `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares ${t.blip_caption}]` : ""}` };
    });
    return { id, date: locomoDate(conv[`session_${n}_date_time`] as string), turns };
  });
  const asked = sessions.at(-1)!.date!;
  return sample.qa
    .filter((q) => LOCOMO_TYPES[q.category])
    .map((q, i) => {
      // A few evidence ids name a turn that isn't there (LoCoMo's own typos); they're dropped rather than guessed.
      const turns = [...new Set(q.evidence.flatMap((e) => e.split(/[;,]\s*/)).map((e) => turnOf.get(e.trim())).filter((k): k is string => !!k))];
      return {
        id: `${sampleId}-q${i}`,
        type: LOCOMO_TYPES[q.category]!,
        question: q.question,
        date: asked,
        answer: String(q.answer ?? ""),
        abstention: false,
        sessions,
        historyKey: sampleId,
        evidence: { sessions: [...new Set(turns.map((k) => k.slice(0, k.lastIndexOf("#"))))], turns },
      };
    });
}
