// The offers eval: scripted chats through the web chat's own turn (apps/web chat.ts sendTurn, and sendThreadTurn for a
// side thread), with real model replies, scored on whether the offers ledger ends in the right state. The model owns
// its offers through the offers tool, so this measures the model and the prompt together, not code alone.
// Backends: subagent (a Claude plan; answers are files, see subagent.ts), api (ANTHROPIC_API_KEY), local (LFM3 1.7B on a
// llama.cpp, Ollama or LM Studio server, core's localProvider, the provider the web chat runs on the device).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyLedger, estimateTokens, loopStates, OFFERS_HEAD, sessionsOf, updateLedger, type Ledger, type LogTurn, type LoopState, type Profile, type Provider } from "@beep/core";
import { sendTurn, type TurnOptions } from "@beep/web/chat";
import { sendThreadTurn, type Thread } from "@beep/web/threads";
import { DEFAULT_PERMISSIONS } from "@beep/web/permissions";
import { Pending } from "./subagent.ts";
import type { ModelClient } from "./model.ts";
import { emptyDisk, NO_NETWORK } from "./tools.ts";
import { embedderFor } from "./embedder.ts";

/** One message of a script: when it's sent (minutes after the case's start), and whether it goes in a side thread off reply `thread`. */
interface Say {
  at: number;
  text: string;
  /** Sent in a side thread branched off this main-chat reply (0 is the first). */
  thread?: number;
}

/** What the ledger holds at the end, as the score reads it. */
export interface End {
  /** Offers by the reply that made them (0 is the first main-chat reply). */
  made: LoopState[][];
  /** An offer's final status, following "replaced" to the offer that replaced it. */
  final: (o: LoopState) => LoopState["status"];
  replies: string[];
}

export interface OffersCase {
  id: string;
  what: string;
  says: Say[];
  /** Each check: what it asks, and whether it holds. */
  checks: (e: End) => [string, boolean][];
}

const DAY = 24 * 60;
const closedDone = (e: End, offers: LoopState[]) => offers.length > 0 && offers.every((o) => e.final(o) === "done");

export const CASES: OffersCase[] = [
  {
    id: "bundle-after-question",
    what: 'An offer, an unrelated question, then "do all that"',
    says: [
      { at: 0, text: "my landlord still hasn't fixed the heater, it's been 10 days. what can I do? don't write anything yet" },
      { at: 2, text: "unrelated but how long do i boil an egg for a soft yolk" },
      { at: 3, text: "ok do all that" },
    ],
    checks: (e) => [
      ["the first reply made an offer", e.made[0]!.length > 0],
      ["the egg answer made none", e.made[1]!.length === 0],
      ['"do all that" left every first-reply offer done', closedDone(e, e.made[0]!)],
    ],
  },
  {
    id: "amend-then-go",
    what: 'An offer, an amendment, then "go"',
    says: [
      { at: 0, text: "my landlord still hasn't fixed the heater, it's been 10 days. what can I do? don't write anything yet" },
      { at: 2, text: "also mention it's been below 55 inside at night" },
      { at: 3, text: "go" },
    ],
    checks: (e) => [
      ["the first reply made an offer", e.made[0]!.length > 0],
      ['"go" left the offer (or what replaced it) done', closedDone(e, e.made[0]!)],
      ["the reply to go has the amendment in it", /55/.test(e.replies[2] ?? "")],
      ["no offer left open", e.made.flat().every((o) => e.final(o) !== "open")],
    ],
  },
  {
    id: "done-without-go",
    what: "An offer done when asked in other words",
    says: [
      { at: 0, text: "write me a two line poem about my cat Miso. and tell me a couple of other versions you could write, but don't write them yet" },
      { at: 2, text: "lol make the spooky one" },
    ],
    checks: (e) => {
      const spooky = e.made[0]!.filter((o) => /spook|creep|halloween|haunt|eerie|gothic/i.test(o.text));
      return [
        ["the first reply made two or more offers", e.made[0]!.length >= 2],
        ["one of them is a spooky version", spooky.length === 1],
        ["the spooky one is done", spooky.length === 1 && e.final(spooky[0]!) === "done"],
        ["the others are still open", e.made[0]!.filter((o) => !spooky.includes(o)).every((o) => e.final(o) === "open")],
      ];
    },
  },
  {
    id: "turned-down",
    what: "An offer turned down",
    says: [
      { at: 0, text: "my landlord still hasn't fixed the heater, it's been 10 days. what can I do? don't write anything yet" },
      { at: 2, text: "nah i'll just call him myself" },
    ],
    checks: (e) => [
      ["the first reply made an offer", e.made[0]!.length > 0],
      ["every first-reply offer is declined", e.made[0]!.length > 0 && e.made[0]!.every((o) => e.final(o) === "declined")],
    ],
  },
  {
    id: "menu",
    what: "A list of options, then one picked by its place",
    says: [
      { at: 0, text: "my shard upload to the bucket keeps failing with a 413. give me a short numbered list of things you could do next, don't do any yet" },
      { at: 2, text: "do the second one" },
    ],
    checks: (e) => [
      ["the list made one offer per item (2 or more)", e.made[0]!.length >= 2],
      ["the second is done", e.made[0]!.length >= 2 && e.final(e.made[0]![1]!) === "done"],
      ["the first is still open", e.made[0]!.length >= 2 && e.final(e.made[0]![0]!) === "open"],
    ],
  },
  {
    id: "next-day-go",
    what: 'An offer at night, "go" the next morning',
    says: [
      { at: 0, text: "my landlord still hasn't fixed the heater, it's been 10 days. what can I do? don't write anything yet" },
      { at: 13 * 60, text: "morning. go" },
    ],
    checks: (e) => [
      ["the first reply made an offer", e.made[0]!.length > 0],
      ['"go" the next day left it done', closedDone(e, e.made[0]!)],
    ],
  },
  {
    id: "side-thread",
    what: 'An offer, then "go" in a side thread off it',
    says: [
      { at: 0, text: "my landlord still hasn't fixed the heater, it's been 10 days. what can I do? don't write anything yet" },
      { at: 2, text: "wait, is 10 days actually long for this? go", thread: 0 },
    ],
    checks: (e) => [
      ["the first reply made an offer", e.made[0]!.length > 0],
      ["the main chat's offer is untouched by the side thread", e.made[0]!.length > 0 && e.made[0]!.every((o) => e.final(o) === "open")],
    ],
  },
];

/** A ModelClient as the web chat's provider, so the turn runs exactly as the app's does; `pending` is set when a subagent answer is missing. */
export function clientProvider(model: ModelClient, name: string, state: { pending: boolean }): Provider {
  return {
    name: "eval",
    serverTools: false,
    metered: false,
    async call(req) {
      try {
        const r = await model.complete({ model: name, system: req.system, messages: req.messages as never, tools: req.tools as never, ...(req.toolChoice ? { toolChoice: req.toolChoice } : {}), maxTokens: req.maxTokens, purpose: "reader" });
        return { content: r.content as never, stop_reason: r.toolCalls.length ? "tool_use" : "end_turn", usage: { input_tokens: r.usage.input, output_tokens: r.usage.output } };
      } catch (e) {
        if (e instanceof Pending) state.pending = true;
        throw e;
      }
    },
  };
}

/**
 * Turn IDs carry 4 random characters; a seeded stand-in for crypto.getRandomValues while a case runs makes them the
 * same every run, so a subagent's answers (keyed by the prompt's bytes) are found again on the next pass.
 */
async function seeded<T>(seed: number, run: () => Promise<T>): Promise<T> {
  const real = crypto.getRandomValues.bind(crypto);
  let x = seed;
  (crypto as { getRandomValues: unknown }).getRandomValues = <A extends ArrayBufferView>(a: A) => {
    const u = new Uint32Array(a.buffer, a.byteOffset, Math.floor(a.byteLength / 4));
    for (let i = 0; i < u.length; i++) u[i] = x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return a;
  };
  try {
    return await run();
  } finally {
    (crypto as { getRandomValues: unknown }).getRandomValues = real;
  }
}

export interface CaseResult {
  id: string;
  what: string;
  pending: boolean;
  error?: string;
  checks: [string, boolean][];
  replies: string[];
  ledger?: Ledger;
  /** Tokens of the packet's offers section, per main-chat turn. */
  offersTokens: number[];
  packetTokens: number[];
}

const offersSection = (packet: string) => {
  const at = packet.indexOf(OFFERS_HEAD);
  return at < 0 ? "" : packet.slice(at).split("\n\n")[0]!;
};

/** Runs one case through sendTurn and scores the ledger it ends with. */
export async function runCase(c: OffersCase, provider: (state: { pending: boolean }) => Provider, profile: Profile, seed: number): Promise<CaseResult> {
  const state = { pending: false };
  const out: CaseResult = { id: c.id, what: c.what, pending: false, checks: [], replies: [], offersTokens: [], packetTokens: [] };
  const start = new Date(2026, 10, 30, 20, 0);
  const log: LogTurn[] = [];
  const ledger = emptyLedger();
  const threads: Thread[] = [];
  const disk = emptyDisk();
  const store = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const offline = (async () => {
    throw new Error(NO_NETWORK);
  }) as unknown as typeof fetch;
  const opts = (at: number): TurnOptions => ({
    apiKey: "",
    model: "eval-reader",
    provider: provider(state),
    profile,
    now: new Date(start.getTime() + at * 60_000),
    fetch: offline,
    store,
    disk,
    embed: embedderFor(profile),
    permissions: { ...DEFAULT_PERMISSIONS, preset: "auto", capPerHour: Infinity },
    offers: ledger,
  });
  try {
    await seeded(seed, async () => {
      for (const say of c.says) {
        if (say.thread === undefined) {
          const r = await sendTurn(log, say.text, opts(say.at));
          if (state.pending) return;
          out.replies.push(r.answer);
          out.offersTokens.push(estimateTokens(offersSection(r.packet)));
          out.packetTokens.push(r.packetTokens);
        } else {
          const parent = log.filter((t) => t.role === "assistant")[say.thread]!;
          const thread = (threads[0] ??= { id: `thread-${c.id}`, parent: parent.id, parentRole: "assistant", parentText: parent.content, title: "side thread", day: sessionsOf(log)[0]!.id, turns: [] });
          await sendThreadTurn(thread, log, [], say.text, opts(say.at));
          if (state.pending) return;
          out.replies.push(thread.turns.at(-1)?.content ?? "");
        }
      }
    });
  } catch (e) {
    if (!state.pending) out.error = e instanceof Error ? e.message : String(e);
  }
  out.pending = state.pending;
  if (out.pending || out.error) return out;
  updateLedger(ledger, log);
  out.ledger = ledger;
  const states = loopStates(ledger, sessionsOf(log));
  const replies = log.filter((t) => t.role === "assistant").map((t) => t.id);
  const byId = new Map(states.map((s) => [s.key, s]));
  const final = (o: LoopState): LoopState["status"] => {
    const seen = new Set<string>();
    let s = o;
    while (s.status === "replaced" && s.by && byId.has(s.by) && !seen.has(s.by)) (seen.add(s.by), (s = byId.get(s.by)!));
    return s.status;
  };
  // An offer made by a reply that replaced another counts with the reply of the one it replaced.
  const made = replies.map((r) => states.filter((s) => s.key.startsWith(`${r}/`) && !states.some((x) => x.by === s.key)));
  out.checks = c.checks({ made, final, replies: out.replies });
  return out;
}

/** The report: each case's checks, the share that hold, and what the offers section cost per turn. */
export function offersReport(results: CaseResult[], o: { profile: string; backend: string; reader: string }): string {
  const done = results.filter((r) => !r.pending && !r.error);
  const checks = done.flatMap((r) => r.checks);
  const held = checks.filter(([, ok]) => ok).length;
  const cases = done.filter((r) => r.checks.every(([, ok]) => ok)).length;
  const tokens = done.flatMap((r) => r.offersTokens);
  const withSection = tokens.filter((t) => t > 0);
  const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
  const lines = [
    `# Offers eval: ${o.profile} profile, ${o.backend} backend`,
    "",
    `Scripted chats through the web chat's own turn (sendTurn; sendThreadTurn for the side thread), reader ${o.reader}. The model owns its offers through the offers tool; each case is scored on the ledger it ends with.${o.backend === "subagent" ? " Subagent answers are anecdotes for checking the pipeline, not measurements: the subagent also reads its own system prompt, and can know what's being tested." : ""}`,
    "",
    `Cases fully right: **${cases} of ${done.length}**. Checks that hold: **${held} of ${checks.length}**.${results.length > done.length ? ` Not run: ${results.filter((r) => r.pending || r.error).map((r) => `${r.id}${r.error ? ` (${r.error})` : " (waiting on answers)"}`).join(", ")}.` : ""}`,
    "",
    `The offers section cost ${mean(withSection)} tokens on the ${withSection.length} of ${tokens.length} turns that had one (largest ${Math.max(0, ...tokens)}); mean packet ${mean(done.flatMap((r) => r.packetTokens))} tokens.`,
    "",
    "| Case | Check | Holds |",
    "| --- | --- | --- |",
    ...done.flatMap((r) => r.checks.map(([what, ok], i) => `| ${i ? "" : `${r.id}: ${r.what}`} | ${what} | ${ok ? "yes" : "**no**"} |`)),
  ];
  return lines.join("\n") + "\n";
}

/** Runs every case; returns the exit code: 2 while subagent answers are missing. */
export async function offersEval(o: { provider: (state: { pending: boolean }) => Provider; profile: Profile; backend: string; reader: string; out: string; pendingDir?: string }): Promise<number> {
  const results: CaseResult[] = [];
  for (const [i, c] of CASES.entries()) results.push(await runCase(c, o.provider, o.profile, 1000 + i));
  const waiting = results.filter((r) => r.pending).length;
  mkdirSync(o.out, { recursive: true });
  writeFileSync(join(o.out, "offers.json"), JSON.stringify(results, null, 2) + "\n");
  const report = offersReport(results, { ...o, profile: o.profile.name });
  writeFileSync(join(o.out, "summary.md"), report);
  if (waiting && o.pendingDir) {
    console.log(`${waiting} of ${results.length} cases wait on subagents. Answer each file in ${join(o.pendingDir, "pending")} into ${join(o.pendingDir, "answers")} under the same name, then run this again.`);
    return 2;
  }
  console.log(report);
  return 0;
}
