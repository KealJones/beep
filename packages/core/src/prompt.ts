// Assembles what the model is sent, in the fixed order that keeps the cached prefix stable:
// system prompt and tools, then the packet, then the recent turns, then the new message.

import type { Turn } from "./chat.ts";
import { readRegisters, REGISTERS_TOOL, RESOLVE_TOOL, resolveReference } from "./lookups.ts";
import { REMEMBER_TOOL } from "./notes.ts";
import { HOOK_NOTE, HOOK_TOOL } from "./hooks.ts";
import { buildPacket, readTurns, rangeOf, searchBudget, searchHistory, turnView, type BuildPacketInput, type Packet, type TurnRange, type TurnView } from "./packet.ts";
import type { Profile } from "./profiles.ts";
import { fileSearch, FILES_TOOL, searchFiles, type FileIndex, type FileSearchInput } from "./filesearch.ts";
import type { SymbolItem } from "./symbols.ts";
import { estimateTokens } from "./text.ts";
import { JOBS_PREFETCH_ID, JOBS_TOOL } from "./jobs.ts";
import { PACKAGE_TOOL, PACKAGES_PREFETCH_ID, packagesToCheck, projectOf, startPackageInfo, type PackageLookup } from "./packages.ts";
import { sessionTime, topicList, topicSystem, topicTree, welcomeBack, type TopicOptions, type Welcome, type WelcomeOptions } from "./topics.ts";
import { RECENT_CALLS_ID, RECENT_CALLS_TOOL, recentCallsText, type CallGist } from "./turn.ts";

export interface PromptParts {
  system: string;
  packet: string;
  recentTurns: Turn[];
  message: string;
}

/** A Messages API content block, as far as the prompt needs one. */
export type PromptBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

export interface PromptMessage {
  role: "user" | "assistant";
  content: string | PromptBlock[];
}

export interface AssembledPrompt {
  system: string;
  /** Ends with the message, so a caller can attach files to it or slot turns in ahead of it. */
  messages: Turn[];
  /** Tool calls already made for the message (profile.packetAs "tools"), to send after `messages`. Empty otherwise. */
  prefetch: PromptMessage[];
}

export function assemblePrompt({ system, packet, recentTurns, message }: PromptParts): AssembledPrompt {
  // Back-to-back turns from the same role are fine: the API joins them into one.
  return {
    system,
    // Role and content only: a turn's ID, time and topics are bookkeeping, and the API refuses fields it doesn't know.
    messages: [{ role: "user", content: `<packet>\n${packet}\n</packet>` }, ...recentTurns.map(({ role, content }) => ({ role, content })), { role: "user", content: message }],
    prefetch: [],
  };
}

/** A packet that found nothing older is only its one-line notice. */
export const packetEmpty = (text: string) => !text.includes("\n");

/** Where the turn has Beep's shell (the web chat), search_history is a command there too, with no limit. */
const SEARCH_SHELL = " For more, run it in bash, where it has no limit into a file: `search_history --from \"\" > /tmp/all.md`, then grep it.";

/** The search tool's definition, the same in every entry point; searchHistory runs it. */
export const SEARCH_TOOL = {
  name: "search_history",
  description:
    "Search all past chats with the user. Returns the best-matching passages with their dates; every turn shows its ID in brackets, as every line from a message in the packet does. " +
    "To read the chat word for word instead, give a turn ID: `around` it (with `before` and `after`, how many turns each side, 3 by default), or `from` one ID `to` another. `from` and `to` also take a date and time like 2026/12/01 14:30 (a date alone covers the whole day); an empty `from` means the earliest turn, an empty or missing `to` the latest. " +
    "You get one search's worth." +
    SEARCH_SHELL,
  input_schema: {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "What to look for" },
      around: { type: "string", description: "A turn ID to read around, word for word" },
      before: { type: "number", description: "With around: turns before it" },
      after: { type: "number", description: "With around: turns after it" },
      from: { type: "string", description: "A turn ID or a date and time (2026/12/01 14:30) to read from, word for word; empty for the earliest" },
      to: { type: "string", description: "The turn ID or date and time to read to; empty or left out for the latest" },
    },
  },
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A day as every entry point names it, "2026/11/26 (Thu)": session ids, dates, and the system prompt's day line. Local time unless `utc`. */
export function dayLabel(d: Date, utc = false): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const [y, m, day, w] = utc ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay()] : [d.getFullYear(), d.getMonth(), d.getDate(), d.getDay()];
  return `${y}/${pad(m + 1)}/${pad(day)} (${DAYS[w]})`;
}

/** The system prompt with today's day line at its end, the one way every entry point tells the model the date. */
export const withToday = (system: string, today: string) => `${system}\n\nToday is ${today}.`;

/** The recall tool's definition, the same in every entry point; recall runs it. Offered wherever search_history is. */
export const RECALL_TOOL = {
  name: "recall",
  description:
    "Look up several things you're missing from past chats in one call. List each gap as a short description of what you need (a name, a date, what was decided, what the user asked for), most important first. Each gap is searched the way search_history searches, one search's worth of results split across the gaps, grouped by gap.",
  input_schema: {
    type: "object" as const,
    properties: { gaps: { type: "array", items: { type: "string" }, description: "What you're missing, one short description per item, most important first" } },
    required: ["gaps"],
  },
};

/**
 * The recall tool: each gap through this turn's search_history function, results grouped by gap. The whole result is one
 * search's worth of units (`units`, the profile's searchResults) split across the gaps, so it fits wherever a search
 * does: at most `units` gaps, the first ones taking any extra unit. Gaps past that are named so the model can ask again.
 */
export function recall(search: (query: string, limit: number) => string, gaps: unknown, units: number): string {
  const list = (Array.isArray(gaps) ? gaps : [gaps]).map((g) => (typeof g === "string" ? g.trim() : "")).filter(Boolean);
  if (!list.length) return "No gaps given: pass a list of what you're missing.";
  const cap = Math.max(1, units);
  const taken = list.slice(0, cap);
  const searched = taken.map((gap, i) => `Gap: ${gap}\n${search(gap, Math.floor(cap / taken.length) + (i < cap % taken.length ? 1 : 0))}`);
  const skipped = list.slice(cap);
  if (skipped.length) searched.push(`Not searched (${cap} ${cap === 1 ? "gap" : "gaps"} a call): ${skipped.join("; ")}`);
  return searched.join("\n\n");
}

export interface MessagePromptInput extends Omit<BuildPacketInput, "code"> {
  system: string;
  /** The user's files (/home and /repos), for search_files and the block form's Code section. */
  files?: FileIndex;
  /** Today's day label: when given, the system prompt ends with it (withToday, #30). The web chat and the eval reader put it there through systemPrompt instead. */
  today?: string;
  /** A note added to the end of the packet, like the web chat's list of open side threads. */
  note?: string;
  /**
   * A background-jobs report (core's JobDesk.report), handed to the model as a job_status call after the message, the
   * way the packet's lookups are, in either packet form. Never in the block: it's command output, not packet.
   */
  jobs?: string;
  /**
   * For the topic list, when the profile names topics: the user's done marks, the time and the settings (topics.ts).
   * With `welcome` and `now`, on a profile with status lines, a long gap since the last message adds the welcome back.
   */
  topics?: Omit<TopicOptions, "embed"> & { welcome?: WelcomeOptions };
  /**
   * The previous reply's tool calls as gists (core's runTurn log). With packetAs "tools" they come in as a recent_calls
   * call the model appears to have made, so "continue" picks up instead of running everything again.
   */
  lastCalls?: CallGist[];
}

/** A system prompt note for an eval reader with no web tools (#27), so the model knows it can't reach the web. */
export const NO_WEB_NOTE = "You can't search the web or read web pages here.";

/** The output cap on a reply to the user: the profile's answerTokens. The web chat and the eval reader both use it. */
export const replyTokens = (profile: Pick<Profile, "answerTokens">) => profile.answerTokens;

/**
 * Said on a forced last round (tools off): after the round cap, or when a reply came back empty. It asks for the
 * answer, not a status report: LFM3 1.7B read the old "what you did, where it stands, and what's left" literally and
 * wrote reports that hedged instead of answering. A turn stopped mid-work (runTurn's cap on fresh contexts) writes its
 * own where-it-stands note instead.
 */
export const LAST_ROUND_NOTE =
  "No more tool calls this turn. Answer the user's message now in plain text, from what you found: lead with the answer. If it isn't in what you found, say so plainly. Only if the work was cut off partway, add one short line at the end on what's left.";

/** The messages with a note added to the end of the last user message (or as one), for that one request only. */
export function withNote<T extends { role: string; content: unknown }>(messages: T[], note: string): T[] {
  const last = messages.at(-1);
  if (last?.role !== "user") return [...messages, { role: "user", content: note } as unknown as T];
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : (last.content as unknown[]);
  return [...messages.slice(0, -1), { ...last, content: [...blocks, { type: "text", text: note }] }];
}

export const PREFETCH_ID = "toolu_beep_prefetch";
export const FILES_PREFETCH_ID = "toolu_beep_prefetch_files";
export const PREFETCH_NOTE =
  "Beep already ran tool calls for this message; they come right after it. Each result is exactly what that tool returns for that query, and it may not be what's needed: if a query looks off, run the tool again with a better one.";

/** The shell tool's description. The web chat runs the shell (apps/web tools.ts); the evals run the same code on an empty disk. */
export const BASH_DESCRIPTION =
  "Run bash: pipes, cat, ls, grep, sed, awk, find, jq, the usual tools. Files: /home (kept between chats), /repos (git clones), /tmp. " +
  "Custom commands: git, gh, curl, wiki, search_history, node, npm, bc, preview and download (show the user a page live, or a file), and beep config for this app's settings (`man` lists them, `<command> --help` explains one). " +
  "To find where something is in the files, search_files first; grep is for every match of exact text, or output to pipe. " +
  "For anything that may take more than a few seconds (a big clone, a long loop), set background: the call returns a job id at once, and the result comes with the user's next message.";

/** The tools every entry point offers, in this order. Web search and fetch are Anthropic's server tools; Haiku takes the older versions. */
export function toolDefs(model: string) {
  const basic = model.includes("haiku");
  return [
    {
      name: "bash",
      description: BASH_DESCRIPTION,
      input_schema: {
        type: "object" as const,
        properties: {
          command: { type: "string", description: 'The command, e.g. ls /home or grep -rn "todo" /home | head' },
          background: { type: "boolean", description: "Run it as a background job instead of waiting for it. The user can keep talking, and can stop it." },
        },
        required: ["command"],
      },
    },
    ...LOOKUP_TOOLS,
    FILES_TOOL,
    PACKAGE_TOOL,
    REMEMBER_TOOL,
    HOOK_TOOL,
    JOBS_TOOL,
    { type: basic ? "web_search_20250305" : "web_search_20260209", name: "web_search", max_uses: 5 },
    { type: basic ? "web_fetch_20250910" : "web_fetch_20260209", name: "web_fetch", max_uses: 5 },
  ];
}

export interface SystemPromptInput {
  /** The tools the request offers. The prompt describes only these, so with none it mentions no tool. */
  tools: readonly { name: string }[];
  /** Today's date as the chat labels it, like "2026/11/26 (Thu)". */
  today: string;
  /** Notes that go between the prompt and the date, like the voice-call note or a side thread's. */
  notes?: string[];
  /** Web search and fetch run in the app (on providers without Anthropic's server tools), so there's no Anthropic sandbox to mention. */
  ownWeb?: boolean;
}

/**
 * The system prompt, the same code for every entry point: the web chat, its side threads and every eval arm. Each
 * sentence is kept whole, so an edit to one is an edit here.
 */
export function systemPrompt({ tools, today, notes = [], ownWeb = false }: SystemPromptInput): string {
  const has = (name: string) => tools.some((t) => t.name === name);
  const web = has("web_search") && has("web_fetch") ? "web search and fetch" : has("web_search") ? "web search" : has("web_fetch") ? "web fetch" : "";
  const kinds = [
    has("bash") ? "a bash shell (with git and gh) whose /home and /repos files are kept between chats" : "",
    has("search_history") ? "a search of all your past chats" : "",
    web,
  ].filter(Boolean);
  const list = kinds.length > 2 ? `${kinds.slice(0, -1).join(", ")}, and ${kinds.at(-1)}` : kinds.join(" and ");
  const sentences = [
    "You are the assistant in Beep, an open-source app by Keal Jones. It's one endless chat with the user that never compacts: each message starts fresh, with your last reply and a packet of what matters from everything said before (the user can open it under their message).",
    "Use it when it helps.",
    "If it doesn't say and you don't know, say so instead of guessing.",
    `Your last reply comes back without the packet and tool results it rested on, so its support may be out of view: that doesn't mean you made it up. Don't take back what you said unless a full result shows it was wrong${has("search_history") ? " (search_history has the exact words)" : ""}.`,
    list ? `You also have tools: ${list}.` : "",
    has("bash") && web && !ownWeb ? "Web search and fetch can run code in Anthropic's own sandbox: that's a different computer from your bash shell, so files made there aren't in your /home, /repos or /tmp." : "",
    has("bash") ? "When you work in a repo under /repos, check its git status before you start there, commit after each working step, and push to the agent/ branch you're working on: unpushed work is only in this browser, so another device won't have it, clearing site data deletes it, and /tmp is gone when the page closes." : "",
    "Write like you're texting a friend: plain and conversational, no headings or tables.",
    has(HOOK_TOOL.name) ? HOOK_NOTE : "",
  ];
  return withToday([sentences.filter(Boolean).join(" "), ...notes].join("\n\n"), today);
}

/** The lookup tools every entry point offers the model, besides search_files (which needs the user's files). */
export const LOOKUP_TOOLS = [SEARCH_TOOL, RECALL_TOOL, REGISTERS_TOOL, RESOLVE_TOOL];
/**
 * The lookup tools for a turn with no Beep shell (`beep` on Claude Code, whose Bash has no search_history command):
 * the same tools, with search_history's description saying nothing of the shell. Keal's one exception to every entry
 * point getting the same text (Dec 6), since the environments genuinely differ.
 */
export const SHELLESS_LOOKUP_TOOLS = [{ ...SEARCH_TOOL, description: SEARCH_TOOL.description.replace(SEARCH_SHELL, "") }, RECALL_TOOL, REGISTERS_TOOL, RESOLVE_TOOL];

/** This turn's lookup tools. Each reads the same turn the packet builder read, so a rerun in the same turn returns identical text. */
export interface TurnLookups {
  /**
   * search_history. The prefetched call came from it, so the model running the same query again gets the same text.
   * It leaves out the turns that ride along raw, since the model already has them word for word.
   * `limit` (default the profile's searchResults) is for recall, which splits one search's units across its gaps.
   */
  search: (query: string, limit?: number) => string;
  /** search_history's range read: turns word for word around one, or from one to another, within one search's budget. */
  read: (range: TurnRange, budget?: number, shell?: boolean) => string;
  /** recall: each gap through this turn's search, one search's worth of units split across the gaps. */
  recall: (gaps: unknown) => string;
  /** read_registers: this turn's registers, as the packet builder holds them. */
  registers: (kind?: string) => string;
  /** resolve_reference: what the resolver makes of a message (the current one by default), as the packet's line says it. */
  resolve: (message?: string) => string;
  /** search_files over the user's files as given (with no files, it says so). */
  files: (input: FileSearchInput) => string;
}

/**
 * The lookups for one message, from the view the packet builder reads (turnView). messagePrompt passes the view its packet
 * used, so it's built once a turn; an entry point with no packet (the evals' bare arm) leaves it out and gets one on first use.
 */
export function turnLookups(input: Omit<BuildPacketInput, "code">, view?: TurnView, index?: FileIndex): TurnLookups {
  const at = () => (view ??= turnView(input));
  const search = (query: string, limit = input.profile.searchResults) => {
    const { current, recentStart } = at();
    // Archived offers the user started fresh on stay masked here too (loops.ts), as in the packet.
    const { due } = at();
    return searchHistory(input.history, query, { ...input.profile, searchResults: limit }, input.embed, { ...(current && { sessionId: current.id, from: recentStart }), hide: due.hidden });
  };
  return {
    search,
    // Archived offers the user started fresh on stay masked here too.
    read: (range, budget = searchBudget(input.profile), shell) => readTurns(at().history, range, budget, shell),
    recall: (gaps) => recall(search, gaps, input.profile.searchResults),
    registers: (kind) => readRegisters(at(), input.history, input.profile.packetTokens, kind),
    resolve: (message) => resolveReference(at(), message ?? input.message),
    files: (query) => searchFiles(index, query, input.profile),
  };
}

/** Runs one lookup tool call by name (search_files aside: it reads the user's files as they are now); undefined when the name isn't one this turn has. */
export function runLookup(name: string, input: Record<string, unknown>, lookups: Partial<TurnLookups>): string | undefined {
  const text = (key: string) => (typeof input[key] === "string" && input[key] ? (input[key] as string) : undefined);
  if (name === SEARCH_TOOL.name) {
    const range = rangeOf(input);
    return range ? lookups.read?.(range) : lookups.search?.(text("query") ?? "");
  }
  if (name === RECALL_TOOL.name) return lookups.recall?.(input.gaps);
  if (name === REGISTERS_TOOL.name) return lookups.registers?.(text("kind"));
  if (name === RESOLVE_TOOL.name) return lookups.resolve?.(text("message"));
  return undefined;
}

/** One tool call made for the model before it saw the message: name, input and result, exactly as sent. */
export interface PrefetchedCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: string;
}

export interface MessagePromptResult extends TurnLookups {
  packet: Packet;
  /** Everything the model was handed in place of the history, as text ("" for nothing), for showing and saving. */
  sent: string;
  /** Estimated tokens of `sent` as the model gets it. */
  tokens: number;
  /** The <packet> block's text alone ("" when none was sent); `sent` also has the prefetched calls flattened in. */
  block: string;
  /** The tool calls made for the model before it saw the message (packetAs "tools"), exactly as sent: name, input, result. */
  prefetched: PrefetchedCall[];
  prompt: AssembledPrompt;
  /** Definitions the model was handed, in the block or through search_files. */
  codeItems: SymbolItem[];
  /** The welcome back added to the packet, when there was one. */
  welcome?: Welcome;
}

/**
 * One message's prompt, the same code for every entry point: build the packet, leave it out when it found nothing
 * older, then the recent turns and the message. With profile.packetAs "tools", the packet's lookups are real tool
 * calls in `prompt.prefetch` (search_history, and search_files when the message names code) instead of sections of the block.
 */
export function messagePrompt({ system: given, today, note: extra, topics, jobs, lastCalls, files: index, ...input }: MessagePromptInput): MessagePromptResult {
  // With profile.topics the model names each message's topics on a hidden last line, reusing the packet's list.
  // With profile.statuses each name carries a status line, and a long gap since the last message adds a welcome back.
  const base = today ? withToday(given, today) : given;
  const system = topicSystem(base, input.profile);
  const { welcome: welcomeOptions, ...treeOptions } = topics ?? {};
  const tree = input.profile.topics ? topicTree(input.history, { ...treeOptions, embed: input.embed }) : undefined;
  const list = tree ? topicList(tree, {}, input.profile.statuses) : "";
  const lastAt = welcomeOptions?.lastAt ?? Math.max(-Infinity, ...input.history.filter((s) => s.turns.length).map((s) => sessionTime(s) ?? -Infinity));
  const welcome = tree && input.profile.statuses && welcomeOptions && topics?.now !== undefined && lastAt > -Infinity ? welcomeBack(tree, topics.now, { ...welcomeOptions, lastAt }) : undefined;
  const note = [extra, list, welcome?.text].filter(Boolean).join("\n\n") || undefined;
  const tools = input.profile.packetAs === "tools" && input.profile.maxToolRounds > 0;
  // In tools mode the code lookup is its own call, so the block gets no Code section.
  // One view for the packet and this turn's tools, so the registers are read once and both see the same turn.
  const view = turnView(input);
  const packet = buildPacket(tools ? input : { ...input, code: index?.symbols }, view);
  const { current } = view;
  const lookups = turnLookups(input, view, index);
  const { search } = lookups;
  const message = input.message;
  const calls: PrefetchedCall[] = [];
  const jobsCall = jobs ? [{ id: JOBS_PREFETCH_ID, name: JOBS_TOOL.name, input: {}, result: jobs }] : [];
  const recentCall = lastCalls?.length ? [{ id: RECENT_CALLS_ID, name: RECENT_CALLS_TOOL.name, input: {}, result: recentCallsText(lastCalls, input.profile) }] : [];

  if (!tools) {
    const block = [packetEmpty(packet.text) ? "" : packet.text, note ?? ""].filter(Boolean).join("\n\n");
    const prompt = assemblePrompt({ system, packet: block, recentTurns: packet.recentTurns, message });
    if (!block) prompt.messages.shift();
    // The last reply's calls (#37) are a call even here: blocking the lookup tools doesn't block them.
    return withCalls(packet, block, block ? packet.tokens : 0, [...recentCall, ...jobsCall], prompt, lookups, packet.code, welcome);
  }

  // The last reply's calls first: they're what this message most often follows on from.
  calls.push(...recentCall);
  // Search runs whenever the packet would have searched and there's older history to search: an empty result is the
  // tool's own "No matches.", which tells the model as much as the block's not-found line did.
  const older = packet.recentTurns.length < (current?.turns.length ?? 0) || input.history.some((s) => s.id !== current?.id && s.turns.length);
  if (packet.retrieved && older) calls.push({ id: PREFETCH_ID, name: SEARCH_TOOL.name, input: { query: packet.resolution.query }, result: search(packet.resolution.query) });
  // Files, like the block's Code section, sit behind no history bar, and the search only comes along when the message
  // names something defined. It's the tool's own search on the message, so running it again gives the same text.
  const lookup = index ? fileSearch(index, { query: input.message }, input.profile) : undefined;
  if (lookup?.items.length) calls.push({ id: FILES_PREFETCH_ID, name: FILES_TOOL.name, input: { query: input.message }, result: lookup.text });

  const head = calls.length ? `${packet.head}\n\n${PREFETCH_NOTE}` : packetEmpty(packet.head) ? "" : packet.head;
  const block = [head, note ?? ""].filter(Boolean).join("\n\n");
  const prompt = assemblePrompt({ system, packet: block, recentTurns: packet.recentTurns, message });
  if (!block) prompt.messages.shift();
  return withCalls(packet, block, estimateTokens(block), [...calls, ...jobsCall], prompt, lookups, lookup?.items ?? [], welcome);
}

/**
 * messagePrompt plus the lookups that wait on the network: today the package_info call, when the message asks about a
 * new version of a dependency in the user's files (packages.ts). The lockfiles are read and the registry calls sent
 * first, then the packet is built while they're out, then the call goes after the others (after job_status). With
 * nothing to look up it's messagePrompt exactly. Never throws for the lookup: a failure is a line in its result.
 */
export async function messagePromptAsync(input: MessagePromptInput & { packages?: Omit<PackageLookup, "project" | "cutoff"> }): Promise<MessagePromptResult> {
  const { packages, ...rest } = input;
  const project = packages ? projectOf(input.files) : undefined;
  const names = packagesToCheck(input.message, project, input.embed);
  const pending = packages && names.length ? await startPackageInfo(names, { ...packages, project, cutoff: input.profile.knowledgeCutoff }) : undefined;
  const built = messagePrompt(rest);
  if (!pending) return built;
  return withLateCalls(built, [{ id: PACKAGES_PREFETCH_ID, name: PACKAGE_TOOL.name, input: { names }, result: await pending() }]);
}

/** A result with calls added after its own, as messagePrompt would have placed them (behind job_status). */
export function withLateCalls(r: MessagePromptResult, late: PrefetchedCall[]): MessagePromptResult {
  if (!late.length) return r;
  const { packet, block, prefetched, prompt, codeItems, welcome, sent: _sent, tokens, ...lookups } = r;
  return withCalls(packet, block, tokens - flatTokens(prefetched), [...prefetched, ...late], { ...prompt, prefetch: [] }, lookups, codeItems, welcome);
}

const flatOf = (calls: PrefetchedCall[]) => calls.map((c) => `${c.name}${c.input.query === undefined ? "" : ` "${c.input.query}"`} returned:\n${c.result}`);
const flatTokens = (calls: PrefetchedCall[]) => (calls.length ? estimateTokens(flatOf(calls).join("\n\n")) : 0);

/** The result with `calls` as one round of tool calls after the message, and in `sent` as text. */
function withCalls(
  packet: Packet, block: string, blockTokens: number, calls: MessagePromptResult["prefetched"], prompt: AssembledPrompt,
  lookups: TurnLookups, codeItems: SymbolItem[], welcome?: Welcome,
): MessagePromptResult {
  if (calls.length)
    prompt.prefetch = [
      { role: "assistant", content: calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input })) },
      { role: "user", content: calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: c.result })) },
    ];
  const flat = flatOf(calls);
  const sent = [block, ...flat].filter(Boolean).join("\n\n");
  return { ...lookups, packet, sent, tokens: blockTokens + flatTokens(calls), block, prefetched: calls, prompt, codeItems, welcome };
}
