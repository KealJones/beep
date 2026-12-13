// How long one packet takes as the history grows, and what the kept search index (core's history-index.ts) costs.
// Stacks k LongMemEval histories into one (sessions renamed so they don't collide, sorted by date) and times
// buildPacket on the claude profile with the real embedder, the way the web chat and the CLI call it: an offers ledger
// caught up between messages, embeddings cached per text. Write-ups: docs/research/history-scale.md and
// docs/research/history-index.md. Rerun it on each release.
//
//   node --expose-gc --max-old-space-size=6000 --experimental-strip-types --no-warnings evals/loop/scale-bench.ts [--data file] [--stack 10,20,40,80] [--json]
//   ... evals/loop/scale-bench.ts --check 50 [--digest out.json]
//
// Each tier prints first-message, later-message and cold-start times, the index's size and memory. Run one tier per
// process (--stack 40) for clean memory numbers: a process that ran a smaller tier first still holds its garbage.
// --check builds every dev question's packet three ways (a fresh index, one grown session by session, one saved and
// loaded) on both shipped profiles, fails on any difference, and writes a digest of each packet and its search hits;
// run it on two builds and compare the digests to show search results didn't change.
//
// It runs on builds from before history-index.ts too (the index rows are left out there), so before and after use
// the same script. The default LongMemEval_S file stacks ~140K-token histories (estimateTokens), so --stack 10 is about
// 1.4M tokens; the first write-up stacked LongMemEval_M cuts instead (PR #97).

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import * as core from "@beep/core";
import { buildPacket, contentWords, cosine, estimateTokens, PROFILES, rebuildLedger, searchUnits, turnView, type Profile, type Session } from "@beep/core";
import { pickAbout } from "../../packages/core/src/about.ts";
import { askedAt } from "../src/arms.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: DATA },
    stack: { type: "string", default: "10,20,40,80" },
    messages: { type: "string", default: "8" },
    check: { type: "string" },
    digest: { type: "string" },
    json: { type: "boolean", default: false },
  },
});
// The index API, when this build has it (it doesn't before history-index.ts).
const ix = core as unknown as Partial<{
  historyIndex: (s: { segmentTokens: number; stemmer: string; gateKey: string }) => { toBytes(): Uint8Array; view(h: Session[], id?: string, cut?: number): unknown };
  loadHistoryIndex: (b: unknown) => boolean;
  resetHistoryIndexes: () => void;
}>;
const hasIndex = typeof ix.historyIndex === "function";
const reset = () => ix.resetHistoryIndexes?.();
const setupOf = (p: Profile) => ({ segmentTokens: p.segmentTokens, stemmer: p.stemmer, gateKey: p.gateKey ?? "" });
const qs = loadLongMemEval(values.data!);
const profile = PROFILES.claude;
const ms = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};
const gc = () => (globalThis as { gc?: () => void }).gc?.();
const mb = (n: number) => Math.round(n / 1e6);
const fmt = (n: number) => n.toLocaleString("en-US");
const sec = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(2)}s` : `${m.toFixed(m < 10 ? 1 : 0)}ms`);

/** Garbage collection time while `f` runs, from the gc performance entries. */
async function withGc<T>(f: () => T): Promise<{ value: T; gc: number; total: number }> {
  let spent = 0;
  const obs = new PerformanceObserver((list) => list.getEntries().forEach((e) => (spent += e.duration)));
  obs.observe({ entryTypes: ["gc"] });
  const t = performance.now();
  const value = f();
  const total = performance.now() - t;
  await new Promise((r) => setTimeout(r, 0)); // gc entries are delivered asynchronously
  obs.disconnect();
  return { value, gc: spent, total };
}

if (values.check) await check(Number(values.check));
else await bench();

async function bench() {
  if (!values.json) console.log(`Build: ${hasIndex ? "kept index (history-index.ts)" : "index rebuilt on every message"}. Node ${process.version}, ${(await import("node:os")).cpus()[0]?.model}.`);
  for (const k of values.stack!.split(",").map(Number)) {
    if (k > qs.length) throw new Error(`--stack ${k}: the file has only ${qs.length} questions`);
    gc();
    const before = process.memoryUsage();
    const stacked: Session[] = qs.slice(0, k).flatMap((q, i) => q.sessions.map((s) => ({ ...s, id: `${i}:${s.id}` })));
    stacked.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
    // The history as an app keeps it (log.json, IndexedDB's one value), and parsed back: a cold open's load.
    const stored = JSON.stringify(stacked);
    const parse = ms(() => JSON.parse(stored));
    const history: Session[] = JSON.parse(stored);
    const tokens = history.reduce((a, s) => a + s.turns.reduce((b, t) => b + estimateTokens(t.content), 0), 0);
    const turns = history.reduce((a, s) => a + s.turns.length, 0);
    const now = new Date("2024-01-01T00:00:00Z");
    const embed = embedderFor(profile)!; // a fresh cache per size, so the first message pays every embedding again
    let offers = rebuildLedger(history); // the app passes its ledger, caught up turn by turn
    const build = (message: string, h = history, currentSessionId?: string) => buildPacket({ history: h, message, profile, embed, now, offers, currentSessionId });
    const messages = [...qs.slice(0, Number(values.messages)).map((q) => q.question), "how many siblings do I have in total?"];

    reset();
    const first = ms(() => build(messages[0]!));
    const row: Record<string, number | string> = { k, sessions: history.length, turns, tokens, historyMB: Buffer.byteLength(stored) / 1e6, historyGzMB: gzipSync(stored).length / 1e6, parse, first };

    if (hasIndex) {
      // Cold start with embeddings cached: (b) the index built from nothing, (c) loaded from its saved bytes.
      reset();
      row.scratch = ms(() => build(messages[0]!));
      const index = ix.historyIndex!(setupOf(profile));
      let bytes = new Uint8Array();
      row.serialize = ms(() => (bytes = index.toBytes()));
      row.indexMB = bytes.length / 1e6;
      row.indexGzMB = gzipSync(bytes).length / 1e6;
      reset();
      gc();
      const bare = process.memoryUsage().heapUsed;
      row.load = ms(() => ix.loadHistoryIndex!(bytes));
      row.loadedFirst = ms(() => build(messages[0]!));
      gc();
      row.indexHeapMB = (process.memoryUsage().heapUsed - bare) / 1e6;
    }

    // Later messages: everything cached that the app keeps cached.
    const later = await withGc(() => messages.map((m) => ms(() => build(m))));
    const sorted = [...later.value].sort((a, b) => a - b);
    row.p50 = sorted[Math.floor((sorted.length - 1) / 2)]!;
    row.worst = sorted.at(-1)!;
    row.gcShare = later.gc / later.total;

    // Where a later message's time goes, each piece timed on its own (the same calls buildPacket makes).
    const m = messages[1]!;
    const input = { history, message: m, profile, embed, now, offers };
    row.tTotal = ms(() => build(m));
    row.tQuery = ms(() => contentWords(m, profile.stemmer));
    row.tBm25 = ms(() => searchUnits(history, m, profile.segmentTokens, undefined, 0, profile.stemmer, profile.gateKey));
    row.tView = ms(() => turnView(input));
    row.tEmbedQuery = ms(() => embedderFor(profile)!(`${m} ${Math.random()}`)); // a new text: tokenized and embedded
    row.tCosine = ms(() =>
      history
        .flatMap((s) => s.turns.filter((t) => t.role === "user").map((t) => cosine(embed(m), embed(t.content))))
        .filter((x) => x >= 0.4)
        .sort((a, b) => b - a),
    );
    row.tAbout = ms(() => pickAbout(history, m, embed, { ...profile.about!, stemmer: profile.stemmer }));

    // Growth: one more turn on a live session (cut where the raw turns start, as the packet searches it), then one whole session.
    const extra = qs[k]!.sessions[0]!;
    const live: Session = { id: "live", date: "2024/01/01 (Mon) 00:00", turns: extra.turns.slice(0, 4) };
    const grown = [...history, live];
    build(m, grown, "live");
    live.turns.push(...extra.turns.slice(4, 6));
    if (hasIndex) {
      row.addTurn = ms(() => ix.historyIndex!(setupOf(profile)).view(grown, "live", live.turns.length - 1));
      const more = [...grown, ...qs[k]!.sessions.slice(1, 2).map((s) => ({ ...s, id: `new:${s.id}` }))];
      row.addSessionTokens = more.at(-1)!.turns.reduce((a, t) => a + estimateTokens(t.content), 0);
      row.addSession = ms(() => ix.historyIndex!(setupOf(profile)).view(more));
      // Deletes: one exchange out of a session in the middle (that session is cut again), then that whole session.
      const mid = Math.floor(more.length / 2);
      const cutOne = more.map((s, i) => (i === mid ? { ...s, turns: s.turns.slice(2) } : s));
      row.deleteTurn = ms(() => ix.historyIndex!(setupOf(profile)).view(cutOne));
      row.deleteSession = ms(() => ix.historyIndex!(setupOf(profile)).view(cutOne.filter((_, i) => i !== mid)));
    }
    row.liveMessage = ms(() => build(m, grown, "live"));
    offers = rebuildLedger([]);

    gc();
    const after = process.memoryUsage();
    row.heapMB = after.heapUsed / 1e6;
    row.rssMB = after.rss / 1e6;
    row.dataHeapMB = (before.heapUsed - 0) / 1e6; // the loaded dataset (every LongMemEval question), before stacking
    if (values.json) console.log(JSON.stringify(row));
    else {
      const n = (v: unknown) => (typeof v === "number" ? sec(v) : "–");
      console.log(
        `\n## ${k} histories: ${fmt(history.length)} sessions, ${fmt(turns)} turns, ${(tokens / 1e6).toFixed(1)}M tokens\n` +
          `history ${(+row.historyMB!).toFixed(1)} MB (gzip ${(+row.historyGzMB!).toFixed(1)}), parse ${n(parse)}\n` +
          `first message ${n(first)} · later p50 ${n(row.p50)}, worst ${n(row.worst)} · GC ${Math.round(+row.gcShare! * 100)}% of later\n` +
          (hasIndex
            ? `cold: index from nothing ${n(row.scratch)} · saved index ${(+row.indexMB!).toFixed(1)} MB (gzip ${(+row.indexGzMB!).toFixed(1)}), serialize ${n(row.serialize)}, load ${n(row.load)}, first search after load ${n(row.loadedFirst)} · index heap ${mb(+row.indexHeapMB! * 1e6)} MB\n` +
              `add a turn ${n(row.addTurn)} · add a ${fmt(+row.addSessionTokens!)}-token session ${n(row.addSession)} · delete an exchange ${n(row.deleteTurn)}, a session ${n(row.deleteSession)}\n`
            : "") +
          `breakdown: total ${n(row.tTotal)} · query words ${n(row.tQuery)} · BM25 search ${n(row.tBm25)} · turn view ${n(row.tView)} · embed query ${n(row.tEmbedQuery)} · cosine over user turns ${n(row.tCosine)} · about lines ${n(row.tAbout)}\n` +
          `message on a live session ${n(row.liveMessage)} · heap ${mb(after.heapUsed)} MB, RSS ${mb(after.rss)} MB (dataset alone ${mb(before.heapUsed)} MB of heap)`,
      );
    }
  }
}

/** Packets from a fresh, a grown and a loaded index must be the same; prints how many questions matched. */
async function check(n: number) {
  const assert = await import("node:assert/strict");
  const dev = devQuestions(qs).slice(0, n);
  const digest: Record<string, string> = {};
  for (const p of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
    const embed = embedderFor(p);
    for (const q of dev) {
      const input = { history: q.sessions, message: q.question, profile: p, currentSessionId: q.current, now: askedAt(q), embed };
      const hits = () =>
        searchUnits(q.sessions, q.question, p.segmentTokens, undefined, 0, p.stemmer, p.gateKey).hits.map(({ hit, confidence, score, features }) => ({
          unit: `${hit.item.sessionId}:${hit.item.start}-${hit.item.end}`,
          rrf: hit.score,
          matched: hit.matched,
          confidence,
          score,
          features,
        }));
      reset();
      const fresh = { packet: buildPacket(input), hits: hits() };
      digest[`${p.name}:${q.id}`] = createHash("sha256").update(JSON.stringify(fresh)).digest("hex");
      if (!hasIndex) continue;
      reset();
      for (let s = 1; s < q.sessions.length; s++) ix.historyIndex!(setupOf(p)).view(q.sessions.slice(0, s));
      const grown = { packet: buildPacket(input), hits: hits() };
      const bytes = ix.historyIndex!(setupOf(p)).toBytes();
      reset();
      assert.ok(ix.loadHistoryIndex!(bytes));
      const loaded = { packet: buildPacket(input), hits: hits() };
      assert.deepStrictEqual(grown, fresh, `${p.name} ${q.id}: grown`);
      assert.deepStrictEqual(loaded, fresh, `${p.name} ${q.id}: loaded`);
    }
  }
  if (values.digest) writeFileSync(values.digest, JSON.stringify(digest, null, 1) + "\n");
  console.log(`${Object.keys(digest).length} packets (${dev.length} dev questions × 2 profiles)${hasIndex ? ": fresh, grown and loaded index identical" : ""}.`);
}
