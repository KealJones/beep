# Decisions

Newest first. Each entry says what was decided and, where it matters, what it replaced.

## 2026-11-30

- **A turn never stops for room; it carries on in a fresh context.** Ported from Squiggle's harness (github.com/KealJones/squiggle: `carryOn`, `checkpoint`, plan and step mode in `app/src/agent.js` and `tasks.js`, docs/harness.md "AI-managed", docs/failures.md cases 18 and 19). Core's `runTurn` is the loop for the web chat, the CLI and the eval reader. Before each round it counts the request (the on-device model's real tokens, else core's estimate); when it won't fit the profile's window with room for the reply, it starts a fresh context: the packet, the recent turns and the message, then a `checkpoint` call carrying a note (each earlier call with a short gist of what it returned, and what the model wrote), then the round it was on, whole, when that leaves room to work. A provider's `ContextFullError` does the same. The user sees one reply. At 4 fresh contexts a turn stops and asks whether to go on, with where it stands. Replaces stopping with "This message needs N tokens" and waiting for "continue", which then redid the same git commands (LFM3 1.7B reviewing a PR in its 6K window). Refusing a call that wasn't offered or couldn't be read moved into the loop too, so the eval reader refuses the same way.
- **Gists are deterministic:** the first two meaningful lines, the exit code, the size and where an output was saved. No model call.
- **Small windows manage themselves (profile `managed`, on for small-local).** Told up front that the window is small and to read big files in pieces; a budget line in the system prompt and after each round's results, with a low-room note under 15% left; a `checkpoint(summary, next)` tool whose summary replaces the gists; `plan(goal, steps)` and `done(result)`, where each step runs in a fresh context with only the message, the goal, the plan and earlier results, a step's one-to-three-line result is all later steps see, and a final context writes the reply from them. A step that ends by asking the user something pauses the plan and asks; the next message is the answer and the plan picks up (Squiggle case 19), as does "continue" after the cap. A tool output over a quarter of the window is saved whole to `/tmp/out/<n>.txt` in the shell, and the model gets its start and end, the path and how to grep, sed or tail it.
- **The claude profile doesn't get them.** A 200K window rarely fills in one turn, Claude works through several steps in one context fine, and plan steps would cost a round trip each and drop the working context. It still chains when a turn fills its window.
- **The next turn sees what the last one did.** Each reply's call log is saved with the turn (and synced), and the next message gets it as a `recent_calls` call the model appears to have made, like the packet's lookups: structured context, never text in the user's message.

- **A model on the device: LFM3 1.7B in the browser, through Tilde.** A fourth kind of provider beside Claude and OpenAI-compatible APIs: no key, no server, nothing leaves the browser. Core's `localProvider` renders the request in LFM3's own chat format (checked character for character against its `chat_template.jinja`) and reads its XML tool calls back, so it gets the same tools and the packet's prefetched calls as real calls, like every other provider. LFM3's special tokens in any message, file or tool output are broken up with a zero-width space, so text can't open a new turn. A `<tool_call>` outside a code fence counts when everything after it is well-formed calls, on its own line or right after the text as the template writes it; anything else, like a mention of the tag, is text. On the forced last round a reply that only calls a tool gets one more try without the tools, then a plain note, never an empty answer. Thinking is off, since a phone writes about 12 tokens a second. Tilde is imported from jsDelivr when first used, as the voice already did, so it isn't in the bundle (it isn't on npm). It's pinned to a commit, not a tag, since it runs next to the keys and chats; the voice's copy is pinned with it. The model file is pinned to a Hugging Face revision, since its URL is the cache key, and its size is checked before and after the download. Settings show the 1.05 GB size and download only on a tap. It runs the small-local profile by default. The evals can't run it (no WebGPU in Node); the gap is listed in the evals README.

- **Any OpenAI-compatible provider runs the web chat,** beside Claude. Core's `providers.ts` makes the model call: Anthropic's Messages API (the same requests as before, byte for byte), or chat completions at a base URL with a key. Messages, tools and replies stay in the Messages API's shape everywhere else, and the OpenAI provider maps them both ways, so the packet's prefetched calls arrive as real function calls there too. Settings offer Claude, Groq, Gemini and OpenRouter's free models, Cloudflare Workers AI and any other server; each key stays in the browser and goes only to its provider's URL. Replaces the 2026-11-25 entry that made v1 Claude only.
- **Web search and fetch are Claude-only.** They run on Anthropic's side, so other providers aren't offered them, the system prompt says so, and the settings note says so.
- **Each model picks a profile, and it's a setting.** Auto gives Claude and big models the claude profile, and models of 4B parameters or fewer by their name (like LFM3 1.7B) the small-local one. Raw turns and the answer length come from the profile.
- **Other providers aren't metered.** Only Anthropic's prices are known, so their calls skip the cost meter, and the hourly spending cap applies only to metered providers: a free one still runs once Claude spending reaches it.
- **The eval reader gets the app's answer cap,** the profile's `answerTokens` through core's `replyTokens` (4,000 on claude, 600 on small-local), instead of the 16K every eval call had. The summarizer and judge keep 16K. Replaces the 16K reader cap; eval runs from here on aren't comparable on cut-off answers with earlier ones.
- **A tool call that can't run safely comes back as an error, never runs:** a name that wasn't offered that round (like a web stand-in on a provider without web tools), or arguments that aren't a JSON object. OpenAI's own API gets `max_completion_tokens`; other servers keep `max_tokens`.
- **Workers AI goes through a relay.** Cloudflare's API answers no browser preflight (checked 2026-11-30; Groq, Gemini, OpenRouter and Cerebras do), so `apps/web/relay/workers-ai.ts` is a Worker you deploy to your own account. It passes chat completions through with your token and adds CORS. A hosted, keyless demo isn't built.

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
