# Decisions

Newest first. Each entry says what was decided and, where it matters, what it replaced.

## 2026-11-30

- **Status lines ride on the topics line.** With `profile.statuses` (claude; off on small-local), each name can carry a status after a colon: `<topics>beep / nested topics: PR #28 open, merge threshold under test</topics>`. No extra model call, and `splitTopics` strips it with the rest. The line is read from the last `<topics>`, so a `<` in a status can't break it, and a piece after a semicolon with no `/` before its first colon rejoins the status before it (so a bare area name right after a status reads as part of that status). It's saved inside the name on the user turn, so sync needs no change. The newest status wins; every one stays in the thread's timeline with the turn it came from. The instruction is core's `STATUS_NOTE`, added by `topicSystem`, so every eval arm sends it too. The packet's topic list shows each live thread's current status, cut to 60 characters, so the model updates it instead of writing it blind; the list's caps stay the same.
- **A thread opens as a status page,** not a list of turns: its status line, the last exchange, the open offers and questions from its replies (the registers' open loops), and its status lines newest first, each jumping to its turn. An area lists its threads with their status lines.
- **Welcome back is a packet note, built in core.** After 8 hours since the last message (a web setting; the web app times it from the later of the last send, main chat or side thread, and the last metered API call, and skips it when there's neither, since a web session's date is only its day; the evals time it from the newest session's date and time), `messagePrompt` adds a note naming the three newest active threads with their status lines, a count of the rest, and one wildcard: the quiet, not-done thread after last time's, in a fixed most-recent-first order, never the same twice in a row. It says the reply may open with a short catch-up and bring the wildcard back only if it fits. Deterministic, no extra model call. The last wildcard is kept in this browser, like done marks, and cleared by a welcome back without one, so a lone quiet thread comes back every other time. Side threads don't get it.
- **Dig mode runs core's `searchResults`,** the search behind the packet and `search_history`, over everything, side threads and archived topics included, 20 hits. Replaces the sidebar's plain text match.

- **Topics are nested `area / thread` names from the reply model.** Each reply ends with a hidden `<topics>` line naming one to three topics for the user's message; it comes off before the reply is shown, saved, synced or read aloud, and the names go on the user turn (and up to GitHub with it). The instruction and the packet's topic list (live threads newest first, then other areas, capped at 30 threads and 20 areas) come from core's `messagePrompt` when the profile has `topics` on (claude; off on small-local), so the evals send what the app sends, and every eval arm strips the line with the same `splitTopics` before judging. Replaces flat names (closed PR #5): in a Haiku test on 160 real interleaved turns from 8 chats, flat names fragmented and mixed chats (47 names, 12 spanning chats), while nested areas matched the real projects (7 areas; clean projects landed in one area 20 of 20 times).
- **Threads merge by Potion cosine 0.85, within an area; areas merge the same way.** The Haiku test made 73 threads for 160 turns, far too fine. 0.85 only merges near-identical names ("kernel crash" and "kernel crash fix" at 0.90; "nested topics" and "topic nesting" at 0.72 stay apart). On the Haiku run's labels no bar from 0.85 to 0.70 merges a single thread (78 stay 78), and lower bars start joining chats, so the default stays. Merging threads by their turns' content centroids didn't work either (clean only where it saves almost nothing), so it isn't in core. Instead the topics note now asks for coarser threads: "a thread is work that lasts days, like a PR or a feature, not one question". Unmeasured (evals/results/topic-sort.md).
- **Thread lifecycle, deterministic and by time:** active, quiet after 7 days unmentioned, archived after 30 (both settings in the web app). Done, from the sidebar or `[done]` after a thread's name in the line, archives at once; a later mention makes it active again, and reopening from the sidebar makes it active from then. An area fades when all its threads have. Archived means out of the sidebar (unless "Show archived" is on) and out of the packet's topic list; never deleted, still found by search. Sidebar marks live in this browser only, like undone rules.
- **A thread's last mention is the newest by time,** not the last in list order, and a side-thread turn counts from its own day (side-thread turns now carry `date`), not the day the thread started. A Done mark made before today's first message records today's session with 0 turns, so any mention later today reopens the thread.
- **No backfill.** Turns from before replies named topics stay untagged. Potion filing unnamed turns under named topics (closed PR #5) was right only about 40% of the time on real chats once #6 fixed its eval leak; `evals/loop/topic-sort.ts` keeps the measurement as research.
- **The sidebar shows areas with their threads,** most recently active first, each with its state and a Done or Reopen button. Replaces the word-count topics list.
- **The app and the evals never differ.** End-to-end evals and tests run exactly what the app runs, same code, defaults and settings; only unit tests of one piece, or evals labeled as testing something not in the app yet, may differ. The evals README lists the gaps still open.
- **The packet's lookups are real tool calls,** in every shipped profile (`packetAs: "tools"`). `search_history` runs with the resolved query, and `find_code` runs when the message names code defined in the user's files, both placed after the message with their queries showing. Each result comes from the same per-turn function the model's own calls use, so the same query in the same turn returns the same text. The packet isn't privileged: it's a demo of what the tools return, and the model can judge a query and run it again. That turn's search leaves out the turns riding along raw. The block form stays only as the `packet-block` ablation. Replaces the eval-only `packet-tools` arm, which rendered the packet's units as a fake result the tool wouldn't return.
- **Code lookup runs in the web chat,** over the code files saved in `/home`. Before, only the evals gave the packet a symbol index.
- **The `packet` arm builds a packet on every question,** like the app, with no `switchAt` fallback to the whole chat.

## 2026-11-26

- **Storage is either/or.** GitHub sync for people who want their history in a repo they own (built in the web app), and a hosted service with accounts for everyone else (not built). Replaces the 2026-11-25 entry that ruled GitHub out for regular users.
- **Follow-ups are read at write time, with no search.** Each turn is tagged by cue words in English and Spanish: offers ("want me to…"), acks ("go"), bundles ("do all that"), corrections ("you forgot"), updates ("actually it's the 24th") and rules. "Go" takes up the newest reply's single offer or asks which. "Do all that" takes up every open offer of the session, including ones talked over in a voice call. "It" in a calculation means the headline number of the last answer, never a number in a list. An update links to the earlier turn it replaces, and that turn shows as changed when it's retrieved.
- **Rules need "from now on", "always" or "never",** and the whole sentence is kept so its scope comes with it. "Remember to" no longer counts, since it mostly caught pasted advice. The web app shows each pinned rule under its message with undo.
- **Small talk and bare acks build no packet** and no "reference unclear" line.
- **Old answers about prices, versions or availability carry a "check before repeating" note** when retrieved, since those go stale (GitHub Models was retired after we'd recommended it).
- **Web app only, until measured:** the raw window widens over earlier same-topic turns (up to 2K tokens), a question that asks about the past gets a "nothing relevant found" line when the search comes back empty, and a hit on a question brings the unit with its answer. The eval profiles keep them off: the answer pull-in cost about 10% more tokens for no recall gain on the dev slice, and the other two can't be measured there.
- **The composer never blocks.** A message sent during a reply shows right away and goes out after it.
- **Interest notes:** expressed interests, preferences and changes to them are saved as dated notes (topic, value, date, source turn), newest wins with history kept, by a background noter after each turn plus a remember tool for explicit asks. Both paths are measured before either is kept.
- **Minimal sufficient context:** the smallest packet that still has what's needed; the budget is a ceiling, not a target. The builder stops adding items below a per-profile confidence cutoff and drops duplicates and filler. Replaces filling every packet to its budget.
- **Unit size capped per profile:** a turn too long for the cap splits at paragraph breaks and is marked as part of a longer turn. Replaces cutting only between exchanges, which let a single unit run to 12K tokens. Small units beat whole exchanges at every budget on the LongMemEval dev slice.
- **Every eval setting comes from the profile:** context window, switch threshold, packet ceiling, cutoff, raw-turn window, unit cap, tools and search size. A small local profile is sized for LFM3 1.7B in the browser, with about 6K tokens of context.
- **Evals run on a Claude plan by default,** with subagents as readers and judges. The API backend is kept for headline numbers.

- **Every model, set per model profile.** Raw-turn window, switch threshold (packets from turn one allowed), packet token budget, gate on or off, and exposed tools are all per profile. Defaults: Claude (long windows, savings on token cost) and small local, e.g. LFM3 1.7B (short, de-duplicated context with junk turns dropped; caching is for speed through KV-cache prefix reuse, not cost).
- **Normal chat first, then packets.** A chat runs as a plain chat until history crosses the profile's threshold, then a per-turn gate decides whether retrieval runs. Replaces retrieval on every turn, since always retrieving can score below never retrieving.
- **The last few turns always ride along raw,** count set per profile.
- **Fixed prompt order:** stable system prompt and tools, then the packet, then recent turns and the new message. Replaces rules-first ordering inside the packet alone.
- **Whole segments and blocks,** never trimmed snippets. Replaces trimming to the hit messages plus a neighbor or two.
- **Line quotes need proof:** a path:line you typed or an exact symbol match, re-read fresh every turn.
- **The model's own recent answers join the registers.**
- **The resolver can say "unsure",** with a tiny trained resolver tested behind the rules.
- **Evals:** a fourth arm with no packet, a harm rate and wasted-lookup count, and per-model sweeps of the raw-turn window and switch threshold.
- **Trust note in every packet:** one fixed line saying the packet is the builder's best guess and not to rely on anything that looks wrong, plus a confidence score, source, date and retrieval reason on every item. Tested on and off per model. Off on the claude profile since 2026-11-27, so the web chat and the evals run one setup.
- **One code path for every entry point:** core's `messagePrompt` builds and sends the packet (left out when it found nothing older), core's `SEARCH_TOOL` is the search tool, and core's `fileEmbedder` builds the embedder from the files pinned in `EMBED_FILES`. The evals and the web chat both call these, so they can't drift apart.
- **A trick eval set** built to fool the packet: sloppy and paraphrased wording, exact wording that pulls the wrong thing, stale facts, near-duplicate or misnamed names, no-answer questions and distractors, scored on large and small models.

Evidence in [research/prefetch.md](research/prefetch.md).

## 2026-11-25

- **Every packet source is also a model tool:** labels, references, past questions and answers, open loops, registers, chat search, memory, facts and files. The packet is a head start, never the only path, so the model can look things up itself when the packet looks incomplete, irrelevant or wrong. Every packet also carries a one- or two-line notice that earlier history was left out, how far back it goes, and that the tools can search it. A tool call right after the packet is logged as a packet miss.
- **Providers:** v1 is Claude only, on your own Anthropic key. The free Cloudflare Workers AI demo is its own provider connection beside it.
- **Labels on every message:** a message can carry more than one topic label. Negative replies ("no", "that didn't work", "not that one") mark the idea or answer they reply to as rejected or superseded, so the packet leaves it out. Tagging rides on the reply call or a tiny classifier, never a separate model call per message. Labels stay only if they beat plain retrieval in the evals.
- **Name and repo: Beep,** in its own repo so the git history shows how it evolved. Picked after a long search for a goofy everyday name that isn't crowded on GitHub or among AI products.
- **Front ends:** one shared core with thin front ends. Command line first (phase 1 is evals), web app next, Mac app last if ever. Other front ends may live in their own repos.
- **License:** Apache-2.0.
- **History storage moves off GitHub** (replaced 2026-11-26: either/or). Syncing history to a git repo was the original plan. Rejected for regular users: GitHub is the wrong home for non-developers, and repo access is too broad. The replacement is a normal hosted service with accounts. Which service, and where encryption happens, is open: see [open-questions.md](open-questions.md).

## 2026-11-24

- **Frontier model first,** on Claude API credits. A small model is a stretch target, evaluated later.
- **Small-model packet target: about 3K tokens,** not 4 to 6K. 3K is already over half a small model's context.
- **Phase 1 is evals:** Beep packet vs classic compaction vs the plain full long conversation, as goal posts.
- **Standalone project,** separate from Squiggle. Squiggle can reuse the core later.

## 2026-11-14 to 16 (original design)

- **One optional sidebar** (in play now, projects, open loops) replaces the earlier pair of a contextual sidebar and a project sidebar.
- **Welcome-back message** is the resurfacing channel. A separate "doors" start screen was dropped.
- **Last call, then archive** replaces snooze and mute. Silence archives, which is reversible.
- **Rule capture:** obvious scope applies at once, ambiguous scope asks once, every rule can be undone.
- **The front model is a strong conversational model,** not a light router in front of workers.
- **GitHub Models is out.** It was retired on 2026-07-30.
- **Background compute on GitHub Actions** (the user's own minutes or a self-hosted runner) is superseded by the hosted-service direction above.
