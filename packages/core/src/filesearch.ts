// search_files: one ranked search over the user's files, for "where do we handle X". Files are cut into chunks along
// their definitions (a function with the comment above it is one chunk), ranked with the BM25 the history search uses
// over code-aware words (fetchWithRetry is "fetchwithretry", "fetch", "with", "retry"), with exact definitions from
// the symbol lookup first. A quoted, /slashed/ or code-shaped query is matched line by line instead, like grep.
// The same function answers the model's call and the call core adds after a message that names code, so the same
// query returns the same text.

import { Bm25 } from "./bm25.ts";
import type { Profile } from "./profiles.ts";
import { languageOf, lookupSymbols, SymbolIndex, type SourceFile, type SymbolDef, type SymbolItem } from "./symbols.ts";
import { contentWords, estimateTokens } from "./text.ts";

/** The file search tool's definition, the same in every entry point; searchFiles runs it. */
export const FILES_TOOL = {
  name: "search_files",
  description:
    "Search the user's files in /home and /repos. Describe what the code does (\"where we retry failed requests\") or name it; " +
    "returns the best places as path:line ranges with short snippets, exact definitions of named functions, classes and types first. " +
    'A "quoted" string, a /regex/, or a query that looks like code or a regex matches line by line instead, like grep. ' +
    "Skips .git, node_modules, build output, binaries and .gitignored files. " +
    "Use this to find where something is; use bash grep to list every match of exact text or to pipe the output.",
  input_schema: {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "What to find: words, a name, a \"quoted string\" or a /regex/" },
      path: { type: "string", description: "Only search under this folder or file, like /repos/beep/src" },
      glob: { type: "string", description: "Only files matching this, like *.ts or src/**/*.{ts,tsx}" },
    },
    required: ["query"],
  },
};

export interface FileSearchInput {
  query: string;
  path?: string;
  glob?: string;
}

export const NO_FILES = "No files in /home or /repos.";
export const NO_FILE_MATCHES = "No matches.";

/** Lines in one chunk at most; a longer definition is cut into several, each labeled with it. */
const CHUNK_LINES = 40;
/** A chunk scoring under this share of the best one stays out, so a strong hit isn't padded with weak ones. */
const MIN_SHARE = 0.3;
/** Snippet lines shown per ranked hit, and how long each may be. */
const SNIPPET_LINES = 3;
const LINE_CHARS = 160;
/** Lines longer than this aren't tested in exact and regex mode (minified code, data). */
const MATCH_LINE_CHARS = 2000;
/**
 * A regex search stops after this long and says how far it got, so a slow pattern can't hold the page. The clock is
 * read between lines, so one line can still run long: that's why patterns that double with every character are refused up
 * front (canBlowUp), and long lines aren't tested.
 */
const REGEX_MS = 1000;
const MAX_QUANTIFIERS = 20;
/** A line expected to take a pattern longer than this is passed over. */
const LINE_MS = 200;
/**
 * Whether a failing match can double with every character: a repeated group that can match one text in two ways, which
 * takes a quantifier or a choice somewhere inside it, at any depth ((a+)+, ((a+))+, (a|a)+), or a long run of quantifiers.
 * What's left grows with a power of the line's length, which quick (below) keeps in hand.
 */
function canBlowUp(bare: string): boolean {
  const varies: boolean[] = [];
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === "(") varies.push(false);
    else if (bare[i] === ")") {
      const inside = varies.pop();
      if (inside && /[+*{]/.test(bare[i + 1] ?? "")) return true;
      if (inside && varies.length) varies[varies.length - 1] = true;
    } else if (/[|+*?{]/.test(bare[i]!) && varies.length) varies[varies.length - 1] = true;
  }
  return false;
}
/** A pattern with each escape and character class as one plain character, and every group opening as a bare "(". */
const bareOf = (source: string) => source.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, "x").replace(/\(\?(?:[:=!]|<[=!]|<\w+>)/g, "(");
/** The places a pattern can match in more than one way: its quantifiers, and its groups with a choice in them. */
// shortcut: a group counts once however many choices it has, so a dozen 8-way groups of the same letter can still hang; count the choices if a real search ever does.
const quantifiers = (bare: string) => bare.match(/[+*?{]|\([^()]*\|/g)?.length ?? 0;
/**
 * How long a line can be and still be tested without a second thought. A pattern with k quantifiers can try up to
 * C(n+k, k+1) ways through n characters (/a*a*a*b/ on 500 a's took 26 seconds); this is where that passes about 0.1 s.
 */
function safeLength(k: number): number {
  for (let n = 1; ; n++) {
    let ways = 1;
    for (let i = 1; i <= k + 1; i++) ways *= (n + k + 1 - i) / i;
    if (ways > 3_000_000 || n >= MATCH_LINE_CHARS) return n;
  }
}
/**
 * Whether a longer line is quick enough. Nothing can stop a match once it's running, so longer and longer starts of the
 * line are timed first. Each says how far the next can safely go, so an ordinary line takes one or two. A slow reading is
 * taken twice, since a busy computer can cause one.
 */
function quick(re: RegExp, line: string, k: number, safe: number): boolean {
  for (let n = safe; n < line.length; ) {
    const start = line.slice(0, n);
    const time = () => {
      const from = performance.now();
      re.test(start);
      return performance.now() - from;
    };
    // Time grows at most with length to the power k + 1: how many times longer a line still fits in LINE_MS. A reading
    // counts as at least 1 ms, since Safari's clock ticks that often.
    const reach = (ms: number) => (LINE_MS / Math.max(ms, 1)) ** (1 / (k + 1));
    const slow = (ms: number) => ms > 4 && reach(ms) < 1.5;
    let ms = time();
    if (slow(ms)) ms = Math.min(ms, time());
    if (slow(ms)) return false;
    n = Math.max(n + 1, Math.floor(n * reach(ms)));
  }
  return true;
}

// ---------- words ----------

// Language keywords and type names: in nearly every chunk, so they only add noise to a ranking.
const CODE_STOP = new Set(
  `const let var function return import export default class interface type new this true false null undefined void async await
  else for while switch case break continue try catch finally throw typeof instanceof extends implements public private protected
  static readonly string number boolean any unknown never def self none pass lambda elif func package struct nil`
    .split(/\s+/)
    .filter(Boolean),
);
const IDENT_PART = /[_$]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/;

/**
 * Code-aware words: each identifier split at camelCase, snake_case and digits, its parts stemmed like the history
 * search's words, plus the whole identifier lowercased, so a name matches itself more strongly than its parts do.
 */
export function codeWords(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[\p{L}_$][\p{L}\p{M}\p{Nd}_$]*|\d+/gu)) {
    const raw = m[0];
    // Words in other scripts and accented ones (comments, docs) split the way the history search's do.
    if (/[^\x00-\x7f]/.test(raw)) {
      out.push(...contentWords(raw));
      continue;
    }
    const parts = raw.split(IDENT_PART).filter(Boolean);
    const whole = raw.replace(/^[_$]+|[_$]+$/g, "").toLowerCase();
    if (parts.length > 1 && whole.length >= 3) out.push(whole);
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower.length < 2 || CODE_STOP.has(lower)) continue;
      out.push(...contentWords(lower));
    }
  }
  return out;
}

// ---------- the index ----------

interface Chunk {
  path: string;
  /** 1-based first and last line. */
  start: number;
  end: number;
  /** The definition the chunk is part of. */
  def?: SymbolDef;
}

export class FileIndex {
  /** The symbol lookup over the code files, which the packet's Code section and search_files' definitions use. */
  readonly symbols: SymbolIndex;
  private lines = new Map<string, string[]>();
  private bm25 = new Bm25<Chunk>();

  constructor(files: SourceFile[]) {
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    this.symbols = new SymbolIndex(sorted.filter((f) => languageOf(f.path)));
    for (const f of sorted) this.add(f);
  }

  get size(): number {
    return this.lines.size;
  }

  get paths(): string[] {
    return [...this.lines.keys()];
  }

  fileLines(path: string): string[] {
    return this.lines.get(path) ?? [];
  }

  /** Ranked chunks for these words, best first. */
  rank(words: string[]): { chunk: Chunk; score: number; matched: string[] }[] {
    return this.bm25.search(words).map((h) => ({ chunk: h.item, score: h.score, matched: h.matched }));
  }

  private add(file: SourceFile): void {
    const lines = file.text.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    this.lines.set(file.path, lines);
    // Each line belongs to the smallest definition around it, comments above it included.
    const owner: (SymbolDef | undefined)[] = new Array(lines.length);
    const defs = [...this.symbols.defsIn(file.path)].sort((a, b) => b.endLine - b.startLine - (a.endLine - a.startLine));
    for (const d of defs) for (let i = d.startLine - 1; i < Math.min(d.endLine, lines.length); i++) owner[i] = d;
    const name = file.path.slice(file.path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "");
    const dir = file.path.split("/").at(-2) ?? "";
    const pathWords = codeWords(`${dir} ${name}`);
    for (let start = 0; start < lines.length; ) {
      let end = start;
      while (end + 1 < lines.length && owner[end + 1] === owner[start] && end + 1 - start < CHUNK_LINES) end++;
      const text = lines.slice(start, end + 1).join("\n");
      const words = codeWords(text);
      if (words.length) {
        const def = owner[start];
        const chunk: Chunk = { path: file.path, start: start + 1, end: end + 1, ...(def ? { def } : {}) };
        this.bm25.add(chunk, [...words, ...pathWords, ...(def ? codeWords(def.name) : [])]);
      }
      start = end + 1;
    }
  }
}

// ---------- scope ----------

/** A glob as a regex body: ** spans folders, * and ? stay inside one, {a,b} picks one. */
function globBody(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{") {
      const close = glob.indexOf("}", i);
      if (close < 0) out += "\\{";
      else {
        out += `(?:${glob.slice(i + 1, close).split(",").map(globBody).join("|")})`;
        i = close;
      }
    } else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close < 0) out += "\\[";
      else {
        out += `[${glob.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else out += ch.replace(/[.+^$()|\\/]/g, "\\$&");
  }
  return out;
}

/** Whether a file is inside `path` (absolute, or a folder name sequence anywhere) and matches `glob`. */
export function inScope(file: string, path?: string, glob?: string): boolean {
  const p = path?.trim().replace(/\/+$/, "");
  if (p) {
    if (p.startsWith("/")) {
      if (file !== p && !file.startsWith(p + "/")) return false;
    } else {
      const rel = p.replace(/^\.\//, "");
      if (!(`${file}/`).includes(`/${rel}/`)) return false;
    }
  }
  const g = glob?.trim();
  if (g && !new RegExp(`(?:^|/)${globBody(g.replace(/^\.?\//, ""))}$`).test(file)) return false;
  return true;
}

// ---------- the search ----------

export interface FileSearch {
  text: string;
  /** The definitions it handed over, from the symbol lookup. */
  items: SymbolItem[];
}

type Mode = { kind: "ranked" } | { kind: "lines"; test: (line: string) => boolean; what: string; regex?: boolean; skipped?: { lines: number } } | { kind: "error"; text: string };

/** Three or more plain words in a row read as a sentence, not code or a pattern. */
const PROSE = /\b[A-Za-z]{2,}\s+[A-Za-z]{2,}\s+[A-Za-z]{2,}\b/;
// Brackets alone read as code ("arr[0]"), so they match exactly; inside /slashes/ they're a character class.
const REGEX_SYNTAX = /\\[bBdDwWsS.()[\]{}|*+?^$/\\]|\.[*+]|\(\?[:=!<]|\w\|\w|^\^|\$$/;
const CODE_SYNTAX = /[(){}[\];=<>]|::|->/;

/** How a query is matched: ranked by default; line by line when it's quoted, /slashed/, or reads as a pattern or code. */
export function queryMode(query: string): Mode {
  const q = query.trim();
  const slashed = /^\/(.+)\/([imsu]*)$/.exec(q);
  if (slashed) return regexMode(slashed[1]!, slashed[2]!, q);
  const quoted = /^(["'`])(.+)\1$/.exec(q);
  if (quoted) return exactMode(quoted[2]!);
  if (PROSE.test(q)) return { kind: "ranked" };
  if (REGEX_SYNTAX.test(q)) {
    const mode = regexMode(q, "", `/${q}/`);
    if (mode.kind === "lines") return mode;
  }
  if (CODE_SYNTAX.test(q)) return exactMode(q);
  return { kind: "ranked" };
}

/** Smart case, like ripgrep's: case only matters when the query has a capital. */
const caseless = (s: string) => !/[A-Z]/.test(s.replace(/\\./g, ""));

function regexMode(source: string, flags: string, what: string): Mode {
  const bare = bareOf(source);
  if (quantifiers(bare) > MAX_QUANTIFIERS) return { kind: "error", text: `That regex has more than ${MAX_QUANTIFIERS} quantifiers and choices, which can take forever. Search for a shorter part of it.` };
  if (canBlowUp(bare))
    return { kind: "error", text: "That regex has a quantified group inside another quantifier, or a choice inside one, like (a+)+ or (a|b)+, which can take forever. Rewrite it without the nesting." };
  const k = quantifiers(bare);
  const safe = safeLength(k);
  try {
    const re = new RegExp(source, flags.includes("i") || caseless(source) ? flags.replace("i", "") + "i" : flags);
    const skipped = { lines: 0 };
    const test = (line: string) => line.length <= MATCH_LINE_CHARS && (line.length <= safe || quick(re, line, k, safe) ? re.test(line) : (skipped.lines++, false));
    return { kind: "lines", test, what, regex: true, skipped };
  } catch (e) {
    return { kind: "error", text: `That regex doesn't parse: ${(e as Error).message}` };
  }
}

function exactMode(text: string): Mode {
  const low = caseless(text);
  const needle = low ? text.toLowerCase() : text;
  return { kind: "lines", test: (line) => line.length <= MATCH_LINE_CHARS && (low ? line.toLowerCase() : line).includes(needle), what: `"${text}"` };
}

const cut = (line: string) => {
  const t = line.trim();
  return t.length > LINE_CHARS ? `${t.slice(0, LINE_CHARS - 1)}…` : t;
};
const label = (d: SymbolDef) => `${d.kind} ${d.container ? `${d.container}.` : ""}${d.name}`;

/** Tests pass a clock to check the regex time limit. */
export interface FileSearchOptions {
  now?: () => number;
}

/** The search_files tool: the text the model gets for one call. */
export function searchFiles(index: FileIndex | undefined, input: FileSearchInput, profile: Profile, opts: FileSearchOptions = {}): string {
  return fileSearch(index, input, profile, opts).text;
}

export function fileSearch(index: FileIndex | undefined, input: FileSearchInput, profile: Profile, opts: FileSearchOptions = {}): FileSearch {
  const none = (text: string): FileSearch => ({ text, items: [] });
  if (!index?.size) return none(NO_FILES);
  const query = input.query.trim();
  if (!query) return none("Give a query: words, a name, a \"quoted string\" or a /regex/.");
  const scope = index.paths.filter((p) => inScope(p, input.path, input.glob));
  if (!scope.length) return none(`No files${input.path ? ` under ${input.path}` : ""}${input.glob ? ` matching ${input.glob}` : ""}.`);
  const mode = queryMode(query);
  if (mode.kind === "error") return none(mode.text);
  if (mode.kind === "lines") {
    const lines = matchLines(index, scope, mode, profile.fileSearchTokens, opts.now ?? (() => performance.now()));
    if (lines) return none(lines);
  }
  const ranked = rankedSearch(index, new Set(scope), query, profile);
  if (mode.kind === "lines") return { ...ranked, text: `No line matches ${mode.what}. Best matches by content instead:\n\n${ranked.text}` };
  return ranked;
}

/** Every matching line as path:line: text, grep -n style, up to the budget; "" when none match. */
function matchLines(index: FileIndex, scope: string[], mode: Extract<Mode, { kind: "lines" }>, budget: number, now: () => number): string {
  const hits: string[] = [];
  const files = new Set<string>();
  const start = now();
  let searched = 0;
  let slow = false;
  const late = () => mode.regex && now() - start > REGEX_MS;
  files: for (const path of scope) {
    if (late()) {
      slow = true;
      break;
    }
    const lines = index.fileLines(path);
    for (let i = 0; i < lines.length; i++) {
      if (i && late()) {
        slow = true;
        break files;
      }
      if (!mode.test(lines[i]!)) continue;
      hits.push(`${path}:${i + 1}: ${cut(lines[i]!)}`);
      files.add(path);
    }
    searched++;
  }
  const passed = mode.skipped?.lines ?? 0;
  const stopped = [slow && `regex too slow: stopped after ${searched} of ${scope.length} files`, passed && `${passed} long line${passed === 1 ? "" : "s"} not tested, too slow for this regex`].filter(Boolean).join("; ");
  if (!hits.length) return stopped ? `No line matches ${mode.what} so far (${stopped}). Narrow it with path or glob, or simplify it.` : "";
  const head = `${hits.length} matching line${hits.length === 1 ? "" : "s"} for ${mode.what} in ${files.size} file${files.size === 1 ? "" : "s"}${stopped ? ` (${stopped})` : ""}:`;
  const shown: string[] = [];
  let tokens = estimateTokens(head) + 20;
  for (const h of hits) {
    const cost = estimateTokens(h) + 1;
    if (tokens + cost > budget) break;
    shown.push(h);
    tokens += cost;
  }
  const more = hits.length - shown.length;
  return [head, ...shown, ...(more ? [`(${more} more; narrow it with path or glob)`] : [])].join("\n");
}

function rankedSearch(index: FileIndex, scope: Set<string>, query: string, profile: Profile): FileSearch {
  const budget = profile.fileSearchTokens;
  // Exact definitions first, from the symbol lookup at the packet's Code section shape: one brings its signature, two or three
  // bring pointers, more bring nothing (the ranked chunks still find them).
  const symbols = lookupSymbols(query, index.symbols, { blockTokens: 0, packetTokens: budget, shape: "signature", only: (d) => scope.has(d.path) });
  const shown = new Set(symbols.items.map((i) => i.def));
  const words = codeWords(query);
  const hits = index.rank(words).filter((h) => scope.has(h.chunk.path) && !(h.chunk.def && shown.has(h.chunk.def)));
  const best = hits[0]?.score ?? 0;
  const parts: string[] = [];
  let tokens = symbols.tokens + 10;
  let more = 0;
  let taken = 0;
  for (const h of hits) {
    if (h.score < best * MIN_SHARE || taken >= profile.fileResults) break;
    const rendered = renderHit(index, h.chunk, new Set(h.matched));
    const cost = estimateTokens(rendered) + 1;
    if (tokens + cost > budget) {
      more++;
      continue;
    }
    parts.push(rendered);
    tokens += cost;
    taken++;
  }
  const sections = [
    ...(symbols.text ? [`Definitions:\n${symbols.text}`] : []),
    ...(parts.length ? [`${symbols.text ? "Other matches" : "Best matches"}:\n${parts.join("\n")}`] : []),
  ];
  if (!sections.length) return { text: NO_FILE_MATCHES, items: [] };
  if (more) sections.push(`(${more} more over the size limit; narrow it with path or glob, or read a file with bash)`);
  return { text: sections.join("\n\n"), items: symbols.items };
}

/** path:start-end (the definition it's in), then the lines that match the most query words. */
function renderHit(index: FileIndex, chunk: Chunk, matched: Set<string>): string {
  const lines = index.fileLines(chunk.path);
  const scored: { at: number; n: number }[] = [];
  for (let i = chunk.start - 1; i < chunk.end; i++) {
    const n = new Set(codeWords(lines[i]!).filter((w) => matched.has(w))).size;
    if (n) scored.push({ at: i, n });
  }
  scored.sort((a, b) => b.n - a.n || a.at - b.at);
  let picked = scored.slice(0, SNIPPET_LINES).map((s) => s.at);
  if (!picked.length) {
    const first = lines.slice(chunk.start - 1, chunk.end).findIndex((l) => l.trim());
    picked = [chunk.start - 1 + Math.max(0, first)];
  }
  picked.sort((a, b) => a - b);
  const head = `${chunk.path}:${chunk.start}-${chunk.end}${chunk.def ? ` (${label(chunk.def)})` : ""}`;
  return [head, ...picked.map((i) => `  ${i + 1}: ${cut(lines[i]!)}`)].join("\n");
}

// ---------- reading the files ----------

/** fs.promises as far as the walk needs it: LightningFS in the browser, Node's fs in tests. */
export interface FilesFs {
  readdir(p: string): Promise<string[]>;
  stat(p: string): Promise<{ isDirectory(): boolean; size: number; mtimeMs: number }>;
  readFile(p: string, encoding: "utf8"): Promise<string>;
}

export const SEARCH_ROOTS = ["/home", "/repos"];
/** Folders never searched: git's own, installed packages, build output and caches. */
export const SKIP_DIRS = new Set([
  ".git", "node_modules", "bower_components", "dist", "build", "out", ".output", "coverage", ".next", ".nuxt", ".svelte-kit",
  ".cache", ".parcel-cache", ".turbo", ".vercel", "target", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache",
]);
const BINARY =
  /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|icns|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|woff2?|ttf|otf|eot|mp3|mp4|m4a|wav|ogg|flac|mov|avi|webm|mkv|wasm|so|dylib|dll|exe|bin|o|a|class|pyc|onnx|safetensors|gguf|pt|pth|ckpt|npy|npz|sqlite|db)$/i;
/** Text, but generated and huge: lockfiles, minified bundles and source maps would drown every search. */
const GENERATED = /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.min\.(?:js|css)$|\.map$/i;
/** Bigger files are skipped, and the walk stops after this many, so a huge clone can't stall a turn. */
export const MAX_FILE_BYTES = 256_000;
export const MAX_FILES = 5000;

/** .gitignore rules, each applying under the folder its file sits in. Last match wins; ! takes a file back. */
export class GitIgnore {
  private rules: { base: string; re: RegExp; negate: boolean; dirOnly: boolean }[] = [];

  add(dir: string, text: string): void {
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.replace(/(?<!\\)\s+$/, "");
      if (!line || line.startsWith("#")) continue;
      const negate = line.startsWith("!");
      if (negate) line = line.slice(1);
      line = line.replace(/^\\/, "");
      const dirOnly = line.endsWith("/");
      if (dirOnly) line = line.replace(/\/+$/, "");
      // A slash anywhere but the end ties the pattern to this folder; without one it matches at any depth.
      const anchored = line.includes("/");
      line = line.replace(/^\//, "");
      if (!line) continue;
      this.rules.push({ base: dir.replace(/\/+$/, ""), re: new RegExp(`${anchored ? "^" : "(?:^|/)"}${globBody(line)}$`), negate, dirOnly });
    }
  }

  ignores(path: string, isDir: boolean): boolean {
    let out = false;
    for (const r of this.rules) {
      if (!path.startsWith(r.base + "/") || (r.dirOnly && !isDir)) continue;
      if (r.re.test(path.slice(r.base.length + 1))) out = !r.negate;
    }
    return out;
  }
}

export interface ListedFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/** The searchable files under the roots, in path order: no skipped folders, binaries, generated or .gitignored files. */
export async function listFiles(fs: FilesFs, roots = SEARCH_ROOTS): Promise<ListedFile[]> {
  const out: ListedFile[] = [];
  const ignore = new GitIgnore();
  const walk = async (dir: string): Promise<void> => {
    const names = (await fs.readdir(dir).catch(() => [] as string[])).sort();
    if (names.includes(".gitignore")) ignore.add(dir, await fs.readFile(`${dir}/.gitignore`, "utf8").catch(() => ""));
    for (const name of names) {
      if (out.length >= MAX_FILES) return;
      const path = `${dir}/${name}`;
      const st = await fs.stat(path).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name) && !ignore.ignores(path, true)) await walk(path);
      } else if (!BINARY.test(name) && !GENERATED.test(name) && st.size <= MAX_FILE_BYTES && !ignore.ignores(path, false)) {
        out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  for (const root of roots) await walk(root);
  return out;
}

/**
 * The FileIndex for the files on a disk, rebuilt only when a file was added, removed or changed (by size and time),
 * and reading again only the files that changed. Keep one per disk.
 */
export class FileIndexCache {
  private key = "";
  private index?: FileIndex;
  private texts = new Map<string, { stamp: string; text: string | null }>();

  async load(fs: FilesFs, roots = SEARCH_ROOTS): Promise<FileIndex> {
    const listed = await listFiles(fs, roots);
    const key = listed.map((f) => `${f.path}\n${f.mtimeMs}:${f.size}`).join("\n");
    if (this.index && key === this.key) return this.index;
    const texts = new Map<string, { stamp: string; text: string | null }>();
    const files: SourceFile[] = [];
    for (const f of listed) {
      const stamp = `${f.mtimeMs}:${f.size}`;
      let entry = this.texts.get(f.path);
      if (entry?.stamp !== stamp) {
        const text = await fs.readFile(f.path, "utf8").catch(() => null);
        // A NUL byte early on means binary, whatever the name says.
        entry = { stamp, text: text !== null && !text.slice(0, 8000).includes("\u0000") ? text : null };
      }
      texts.set(f.path, entry);
      if (entry.text !== null) files.push({ path: f.path, text: entry.text });
    }
    this.texts = texts;
    this.key = key;
    return (this.index = new FileIndex(files));
  }
}
