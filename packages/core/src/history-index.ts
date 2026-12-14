// The keyword index over history units, kept between messages instead of built again for each one
// (docs/research/history-scale.md). It keeps raw counts only: which units hold each word and how often, and each
// unit's length. IDF and the average length are worked out at search time over exactly the units searched, so a unit
// added later, or an index loaded from storage, scores to the bit what a fresh build would.
//
// packet.ts searchUnits is its only reader, so the packet, search_history, dig mode and every eval go through it.
// Each session's units are kept with what they were cut from; a session that changed (an edit, a delete, a pull that
// brought in older turns, a turn masked by "start fresh") is cut and indexed again, a session no longer searched is
// dropped, and a growing session only indexes its new units.

import type { Session } from "./chat.ts";
import { idfOf, K1, termScore, type Hit } from "./bm25.ts";
import { segmentKey, splitIntoSegments, type KeyDenoise, type Segment } from "./segments.ts";
import { contentWords, type Stemmer } from "./text.ts";

/** What a search cuts and indexes by: three profile settings. One index per combination. */
export interface IndexSetup {
  segmentTokens: number;
  stemmer: Stemmer;
  gateKey: KeyDenoise;
}

/** Bump when contentWords, splitIntoSegments or segmentKey change what they return, so saved indexes are rebuilt. */
const INDEX_VERSION = 1;

/** The three keyword indexes over the same units: every word, the user's words, the denoised gate key (packet.ts). */
const ALL = 0;
const USER = 1;
const KEY = 2;

/** Per word, the units holding it and how often, as pairs (unit, count) in an array that grows by doubling. */
type List = { a: Uint32Array; n: number };

/** One session as indexed. */
interface Entry {
  id: string;
  date?: string;
  /** The turns' texts and roles ("u"/"a" per turn) it was cut from; a loaded entry has only `hash` until a search checks it. */
  texts?: string[];
  roles?: string;
  hash?: number;
  /** Its units, in order. */
  docs: number[];
  segments?: Segment[];
}

/** Read access to one of the three indexes for one search, shaped like Bm25's (bm25.ts). */
export interface Ranked {
  search(words: string[]): Hit<Segment>[];
  ceiling(words: string[]): number;
  idf(term: string): number;
}

export interface IndexView {
  all: Ranked;
  user: Ranked;
  /** The denoised gate key's index; the same object as `all` without a gateKey. */
  key: Ranked;
  /** A unit's word count (all words), for the gate's length feature. */
  length(seg: Segment): number;
}

export class HistoryIndex {
  readonly setup: IndexSetup;
  private entries = new Map<string, Entry>();
  private postings: Map<string, List>[];
  /** Per unit: its length in each index, its session (undefined once dropped) and its place in that session's units. */
  private lengths: number[][];
  private owner: (Entry | undefined)[] = [];
  private place: number[] = [];
  private dead = 0;
  /** Bumped on every change, so a caller saves only when something changed. */
  changes = 0;

  constructor(setup: IndexSetup) {
    this.setup = { segmentTokens: setup.segmentTokens, stemmer: setup.stemmer, gateKey: setup.gateKey };
    const kinds = setup.gateKey ? 3 : 2;
    this.postings = Array.from({ length: kinds }, () => new Map());
    this.lengths = Array.from({ length: kinds }, () => []);
  }

  /**
   * Catches the index up with `history` (the current session cut before `recentStart`, as search sees it) and returns
   * the three indexes over exactly those units, in history order.
   */
  view(history: readonly Session[], currentId?: string, recentStart = 0): IndexView {
    const order: Entry[] = [];
    const cut = new Map<Entry, Session>();
    const seen = new Set<Entry>();
    const repeats = new Map<string, number>();
    for (const session of history) {
      const view = session.id === currentId ? { ...session, turns: session.turns.slice(0, recentStart) } : session;
      // Two sessions with one id (evals can have them) are kept apart by how many came before.
      const n = repeats.get(view.id) ?? 0;
      repeats.set(view.id, n + 1);
      const key = n ? `${view.id}\u0000${n}` : view.id;
      let e = this.entries.get(key);
      if (!e || !matches(e, view)) e = this.index(key, view, e);
      order.push(e);
      cut.set(e, view);
      seen.add(e);
    }
    for (const [key, e] of this.entries) if (!seen.has(e)) this.drop(key, e);
    // shortcut: compacts once dropped units outnumber live ones; a long eval run rebuilds about once per question, like before.
    if (this.dead > 1000 && this.dead > this.owner.length - this.dead) this.compact();

    const rank = new Int32Array(this.owner.length).fill(-1);
    let n = 0;
    for (const e of order) for (const d of e.docs) rank[d] = n++;
    const postings = this.postings;
    const lengths = this.lengths;
    const owner = this.owner;
    const place = this.place;
    const ofSeg = new Map<Segment, number>();
    const unit = (d: number): Segment => {
      const e = owner[d]!;
      const seg = (e.segments ??= splitIntoSegments(cut.get(e)!, this.setup.segmentTokens))[place[d]!]!;
      ofSeg.set(seg, d);
      return seg;
    };
    const ranked = (k: number): Ranked => {
      const list = postings[k]!;
      const len = lengths[k]!;
      let total = 0;
      for (const e of order) for (const d of e.docs) total += len[d]!;
      const dfs = new Map<string, number>();
      const idf = (t: string) => {
        let df = dfs.get(t);
        if (df === undefined) {
          df = 0;
          const l = list.get(t);
          if (l) for (let i = 0; i < l.n; i += 2) if (rank[l.a[i]!]! >= 0) df++;
          dfs.set(t, df);
        }
        return idfOf(n, df);
      };
      return {
        idf,
        ceiling: (words) => [...new Set(words)].reduce((sum, t) => sum + idf(t) * (K1 + 1), 0),
        // The same sums in the same order as Bm25.search: per unit, word by word in query order.
        search: (words) => {
          if (n === 0) return [];
          const avg = total / n || 1;
          const found = new Map<number, { score: number; matched: string[] }>();
          for (const t of new Set(words)) {
            const l = list.get(t);
            if (!l) continue;
            const w = idf(t);
            for (let i = 0; i < l.n; i += 2) {
              const d = l.a[i]!;
              if (!(rank[d]! >= 0)) continue;
              let h = found.get(d);
              if (!h) found.set(d, (h = { score: 0, matched: [] }));
              h.score += termScore(1, w, l.a[i + 1]!, len[d]!, avg);
              h.matched.push(t);
            }
          }
          return [...found]
            .sort((a, b) => rank[a[0]]! - rank[b[0]]!)
            .map(([d, h]) => ({ item: unit(d), score: h.score, matched: h.matched }))
            .sort((a, b) => b.score - a.score);
        },
      };
    };
    const all = ranked(ALL);
    return { all, user: ranked(USER), key: this.setup.gateKey ? ranked(KEY) : all, length: (seg) => lengths[ALL]![ofSeg.get(seg)!] ?? 0 };
  }

  /** Cuts and indexes a session, replacing `old`. When old's turns start the session, only its last unit and what follows are new. */
  private index(key: string, view: Session, old?: Entry): Entry {
    const segments = splitIntoSegments(view, this.setup.segmentTokens);
    let keep = 0;
    if (old?.texts && old.segments && old.date === view.date && old.texts.length < view.turns.length && old.texts.every((t, i) => t === view.turns[i]!.content && old.roles![i] === view.turns[i]!.role[0])) {
      // Units are cut greedily from the front, so every unit of the old turns but the last comes out the same.
      keep = Math.max(0, old.segments.length - 1);
      for (let i = 0; i < keep; i++) if (!sameCut(old.segments[i]!, segments[i])) keep = 0;
    }
    if (old) for (const d of old.docs.slice(keep)) this.kill(d);
    const e: Entry = { id: view.id, date: view.date, texts: view.turns.map((t) => t.content), roles: rolesOf(view), docs: old ? old.docs.slice(0, keep) : [], segments };
    for (const d of e.docs) this.owner[d] = e;
    for (let i = keep; i < segments.length; i++) this.add(e, view, segments[i]!, i);
    this.entries.set(key, e);
    this.changes++;
    return e;
  }

  private add(e: Entry, session: Session, seg: Segment, place: number) {
    const { stemmer, gateKey } = this.setup;
    const d = this.owner.length;
    const words = contentWords(seg.turns.map((t) => t.content).join("\n"), stemmer);
    this.put(ALL, d, words);
    this.put(USER, d, contentWords(seg.turns.filter((t) => t.role === "user").map((t) => t.content).join("\n"), stemmer));
    if (gateKey) this.put(KEY, d, contentWords(segmentKey(session, seg, gateKey, (t) => contentWords(t, stemmer)), stemmer), gateKey.includes("fulllen") ? words.length : undefined);
    this.owner.push(e);
    this.place.push(place);
    e.docs.push(d);
  }

  private put(k: number, d: number, words: string[], length = words.length) {
    this.lengths[k]![d] = length;
    const tf = new Map<string, number>();
    for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);
    const list = this.postings[k]!;
    for (const [w, f] of tf) {
      let l = list.get(w);
      if (!l) list.set(w, (l = { a: new Uint32Array(4), n: 0 }));
      if (l.n + 2 > l.a.length) {
        const a = new Uint32Array(l.a.length * 2);
        a.set(l.a.subarray(0, l.n));
        l.a = a;
      }
      l.a[l.n++] = d;
      l.a[l.n++] = f;
    }
  }

  private kill(d: number) {
    this.owner[d] = undefined;
    this.dead++;
  }

  private drop(key: string, e: Entry) {
    for (const d of e.docs) this.kill(d);
    this.entries.delete(key);
    this.changes++;
  }

  /** Unit numbers in session order, dropped units left out: the order compaction and saving use. */
  private renumber(): { map: Int32Array; live: number } {
    const map = new Int32Array(this.owner.length).fill(-1);
    let live = 0;
    for (const e of this.entries.values()) for (const d of e.docs) map[d] = live++;
    return { map, live };
  }

  /** Drops the dropped units for good. New arrays throughout, so a view handed out before keeps working. */
  private compact() {
    const { map, live } = this.renumber();
    const owner: (Entry | undefined)[] = new Array(live);
    const place: number[] = new Array(live);
    const lengths = this.lengths.map(() => new Array<number>(live));
    for (let d = 0; d < this.owner.length; d++) {
      const to = map[d]!;
      if (to < 0) continue;
      owner[to] = this.owner[d];
      place[to] = this.place[d]!;
      this.lengths.forEach((len, k) => (lengths[k]![to] = len[d]!));
    }
    this.postings = this.postings.map((list) => {
      const out = new Map<string, List>();
      for (const [w, l] of list) {
        const a = new Uint32Array(l.n);
        let n = 0;
        for (let i = 0; i < l.n; i += 2) {
          const to = map[l.a[i]!]!;
          if (to < 0) continue;
          a[n++] = to;
          a[n++] = l.a[i + 1]!;
        }
        if (n) out.set(w, { a: n === a.length ? a : a.slice(0, n), n });
      }
      return out;
    });
    for (const e of this.entries.values()) e.docs = e.docs.map((d) => map[d]!);
    this.owner = owner;
    this.place = place;
    this.lengths = lengths;
    this.dead = 0;
  }

  /**
   * The index as bytes, to keep next to the history (IndexedDB in the browser, a file in the CLI). Dropped units are
   * left out and each session's units are numbered together. Derived data: losing it costs one rebuild, never a result.
   */
  toBytes(): Uint8Array {
    const { map, live } = this.renumber();
    const entries = [...this.entries].map(([key, e]) => [key, e.id, e.date ?? null, (e.hash ??= sessionHash(e.id, e.date, e.texts!, e.roles!)), e.docs.length] as const);
    const words = this.postings.map((list) => [...list].filter(([, l]) => l.n).map(([w]) => w));
    // Per index: unit lengths, then per word its pair count, then the pairs.
    let size = 0;
    for (let k = 0; k < this.postings.length; k++) size += live + words[k]!.length + [...this.postings[k]!.values()].reduce((a, l) => a + l.n, 0);
    const body = new Uint32Array(size);
    let at = 0;
    this.postings.forEach((list, k) => {
      const len = this.lengths[k]!;
      for (let d = 0; d < this.owner.length; d++) if (map[d]! >= 0) body[at + map[d]!] = len[d]!;
      at += live;
      const counts = at;
      at += words[k]!.length;
      words[k]!.forEach((w, i) => {
        const l = list.get(w)!;
        let n = 0;
        for (let j = 0; j < l.n; j += 2) {
          const to = map[l.a[j]!]!;
          if (to < 0) continue;
          body[at++] = to;
          body[at++] = l.a[j + 1]!;
          n += 2;
        }
        body[counts + i] = n;
      });
    });
    const head = new TextEncoder().encode(JSON.stringify({ stamp: stamp(), setup: this.setup, units: live, entries, words, size: at, sum: checksum(body.subarray(0, at)) }));
    const pad = (4 - ((8 + head.length) % 4)) % 4;
    const out = new Uint8Array(8 + head.length + pad + at * 4);
    out.set(MAGIC);
    new DataView(out.buffer).setUint32(4, head.length, true);
    out.set(head, 8);
    out.set(new Uint8Array(body.buffer, 0, at * 4), 8 + head.length + pad);
    return out;
  }

  /** An index from toBytes, or undefined when the bytes aren't one this build wrote (another version, cut short, damaged). */
  static fromBytes(bytes: Uint8Array): HistoryIndex | undefined {
    try {
      if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) return undefined;
      const headLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(4, true);
      const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLength)));
      if (head.stamp !== stamp()) return undefined;
      const start = 8 + headLength + ((4 - ((8 + headLength) % 4)) % 4);
      if (bytes.length !== start + head.size * 4) return undefined;
      // A Buffer from fs can sit at any offset in its pool; a Uint32Array needs 4-byte alignment.
      const body = (bytes.byteOffset + start) % 4 ? new Uint32Array(bytes.slice(start).buffer) : new Uint32Array(bytes.buffer, bytes.byteOffset + start, head.size);
      if (checksum(body) !== head.sum) return undefined;
      const index = new HistoryIndex(head.setup);
      const units: number = head.units;
      if (head.words.length !== index.postings.length) return undefined;
      let d = 0;
      for (const [key, id, date, hash, count] of head.entries as [string, string, string | null, number, number][]) {
        const e: Entry = { id, ...(date === null ? {} : { date }), hash, docs: [] };
        for (let i = 0; i < count; i++, d++) {
          e.docs.push(d);
          index.owner.push(e);
          index.place.push(i);
        }
        index.entries.set(key, e);
      }
      if (d !== units) return undefined;
      let at = 0;
      for (let k = 0; k < index.postings.length; k++) {
        index.lengths[k] = Array.from(body.subarray(at, at + units));
        at += units;
        const words: string[] = head.words[k];
        const counts = body.subarray(at, at + words.length);
        at += words.length;
        words.forEach((w, i) => {
          const n = counts[i]!;
          const a = body.subarray(at, at + n);
          at += n;
          for (let j = 0; j < n; j += 2) if (a[j]! >= units || a[j + 1]! < 1) throw new Error("bad pair");
          index.postings[k]!.set(w, { a, n });
        });
      }
      return at === head.size ? index : undefined;
    } catch {
      return undefined;
    }
  }
}

/** The first 4 bytes of a saved index; the next 4 are its header's length. */
const MAGIC = new TextEncoder().encode("BPX1");

/** Same cut: the old unit and the new one cover the same turns, in the same pieces. */
const sameCut = (a: Segment, b?: Segment) => !!b && a.start === b.start && a.end === b.end && !!a.partial === !!b.partial && a.turns.length === b.turns.length;

const rolesOf = (s: Session) => s.turns.map((t) => t.role[0]).join("");

/** Whether `e` was cut from exactly this session: by its texts when it has them, else (just loaded) by hash. */
function matches(e: Entry, view: Session): boolean {
  if (e.id !== view.id || e.date !== view.date) return false;
  if (e.texts) return e.texts.length === view.turns.length && e.roles === rolesOf(view) && e.texts.every((t, i) => t === view.turns[i]!.content);
  const texts = view.turns.map((t) => t.content);
  const roles = rolesOf(view);
  if (sessionHash(view.id, view.date, texts, roles) !== e.hash) return false;
  e.texts = texts;
  e.roles = roles;
  return true;
}

/** A 53-bit hash (cyrb53's mixing) of what a session's units are cut from: id, date, roles and every text, each length-prefixed. */
export function sessionHash(id: string, date: string | undefined, texts: readonly string[], roles: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  const code = (c: number) => {
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  };
  const text = (s: string) => {
    code(s.length & 0xffff);
    code(s.length >>> 16);
    for (let i = 0; i < s.length; i++) code(s.charCodeAt(i));
  };
  text(id);
  code(date === undefined ? 1 : 0);
  text(date ?? "");
  text(roles);
  for (const t of texts) text(t);
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function checksum(words: Uint32Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i]!, 0x01000193);
  return h >>> 0;
}

/** The version, plus what the tokenizer and unit cutter make of a sample: a change to either that forgets the version still reads as another version. */
let stamped: string | undefined;
function stamp(): string {
  if (stamped) return stamped;
  const text =
    "Certainly! I'd be happy to help. Here are some tips: The dogs were running 4096 laps; she's studying ladies' dresses.\n\nWe'd tried caching, didn't we? Hope this helps!";
  const sample: Session = { id: "s", date: "2026/01/01", turns: [{ role: "user", content: "why are my builds slow" }, { role: "assistant", content: text }] };
  const words = (["suffix", "porter"] as const).map((s) => contentWords(text, s).join(" "));
  const cut = JSON.stringify(splitIntoSegments(sample, 12));
  const key = segmentKey(sample, splitIntoSegments(sample, 400)[0]!, "boilerplate+overlap+head:20", (t) => contentWords(t));
  return (stamped = `${INDEX_VERSION}:${sessionHash("", undefined, [...words, cut, key], "")}`);
}

const indexes = new Map<string, HistoryIndex>();
let latest: HistoryIndex | undefined;
let saved = new WeakMap<HistoryIndex, number>();
const setupKey = (s: IndexSetup) => `${s.segmentTokens}|${s.stemmer}|${s.gateKey}`;

/** The index every search with these settings shares, in this page or process. */
export function historyIndex(setup: IndexSetup): HistoryIndex {
  const key = setupKey(setup);
  let index = indexes.get(key);
  if (!index) indexes.set(key, (index = new HistoryIndex(setup)));
  latest = index;
  return index;
}

/**
 * Puts a saved index (HistoryIndex.toBytes) in place for its settings. Anything that isn't one is ignored, and the
 * first search builds the index from the history instead. Returns whether it was taken.
 */
export function loadHistoryIndex(bytes: unknown): boolean {
  const index = bytes instanceof Uint8Array ? HistoryIndex.fromBytes(bytes) : undefined;
  if (!index) return false;
  indexes.set(setupKey(index.setup), index);
  saved.set(index, index.changes);
  return true;
}

/**
 * The last-searched index as bytes, when it changed since it was last loaded or saved; undefined when it didn't.
 * `always` returns it anyway, for a place that has no good copy yet (one process can save to more than one).
 */
export function historyIndexToSave(always = false): Uint8Array | undefined {
  if (!latest || (!always && saved.get(latest) === latest.changes)) return undefined;
  saved.set(latest, latest.changes);
  return latest.toBytes();
}

/** Catches every index in memory up with `history` now, so after a delete nothing deleted stays in one or in its next save. */
export function refreshHistoryIndexes(history: readonly Session[]) {
  for (const index of indexes.values()) index.view(history);
}

/** Forgets every index in memory (tests and benchmarks, to time a build from nothing). */
export function resetHistoryIndexes() {
  indexes.clear();
  latest = undefined;
  saved = new WeakMap();
}
