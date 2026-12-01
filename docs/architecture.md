# Architecture

## How a turn works

```mermaid
flowchart TD
    U[You] --> I[New message]
    I --> L[(Append-only log)]
    L --> S[Session splitter<br/>30-minute gaps]
    L --> K[Sorter<br/>each span to a thread, NEW, or inbox]
    L --> R[Registers<br/>open loops, results, lists, rules]
    S --> P
    K --> P
    R --> P
    P[Packet builder<br/>every turn] --> M[Model]
    M --> O[Reply]
    O --> L
    M -. gap? .-> G[Forced recall<br/>injected as a tool result]
    G -.-> M
```

Nothing is summarized away. The packet is rebuilt from the log on every turn, and anything it missed can be pulled back in.

## Fresh context: the core bet

Once a chat is past its model's threshold, the model never sees a running transcript. Every turn the context is rebuilt from scratch, so nothing grows and nothing ever gets compacted. That's what makes the chat endless. Short chats just run as normal chats, since a packet only pays off once history is long.

- **A normal chat** sends the whole conversation every turn. It grows until it has to be summarized, and summaries lose things, like a standing rule.
- **Beep** treats every message as brand new, then pulls in only what that message needs: your rules, the state of the threads it touches, and the raw words from the past that matter.
- **So the packet builder is the product.** Choosing what goes in, and what stays out, within a fixed size is the core problem, not a side detail.

## Model profiles

Beep is for every model, not just Claude, and the right amount of context differs a lot between them. Each model gets a profile:

| Setting | What it controls |
| --- | --- |
| Raw-turn window | How many recent turns always ride along word for word |
| Switch threshold | How long the history gets before packets replace the plain chat. Can be turn one |
| Packet budget | Token size of the packet |
| Gate | Whether a per-turn gate can skip retrieval |
| Tools | Which lookup tools the model gets |

Two defaults ship:

- **Claude:** long windows and a late switch. The win is token cost, since cached history is already cheap and a packet only beats it once the chat is long.
- **Small local, e.g. LFM3 1.7B:** a short window, an early switch and a budget of about 3K tokens. Repeats and junk turns get dropped, because small models fall apart on long, repetitive context. Caching here is about speed: a local runtime like llama.cpp reuses the KV cache for an unchanged prompt prefix, so the stable part isn't reprocessed.

The evals sweep the window and the threshold for each model, so the defaults come from measurements.

## Storage

- **Append-only log.** Every turn gets a permanent global ID when it's written, and nothing is ever edited or renumbered. It is the source of truth; everything else is a cache that can be rebuilt from it.
- **Sessions** split on gaps of 30 minutes or more. They're only a display grouping, so re-splitting them can't break anything.
- **Spans, not turns.** Pointers address a turn ID plus a sentence or character range, because one message often covers several topics.
- **Threads have stable IDs with aliases,** never free-text names, so three different names for the same project stay one thread.
- **Span-to-span links.** The sorter records "this span continues that earlier span", and a thread is a connected group of linked spans. Merging and splitting are just adding or removing links, and user corrections become permanent "together" or "never together" rules.
- **Pick, don't invent.** The sorter pulls a few candidate threads and must choose one of them, NEW, or the unsorted inbox, quoting its evidence. Unsure beats wrong.
- **State files and status lines are a cache.** Every claim in them points back at a span, so drift can be caught. Thread state keeps a timeline: what was decided, what got rejected or replaced, and what you changed your mind to, each with a date and a pointer, so it knows where you landed and not just what you once said.
- **Registers.** Open loops, results, lists, rules and the model's own recent answers are tagged when a turn is written, so "go", "yes" or "now do all that" resolve deterministically, and the model stays consistent with what it already said.
- **Multi-label topics.** A message can carry several topic labels, since one message often touches more than one subject.
- **Negative replies.** "No", "that didn't work" and "not that one" mark the idea or answer they reply to as rejected or superseded. The packet leaves it out, so shot-down ideas don't come back as false memories.
- **Cheap tagging.** Labels come from the reply call's structured output or a tiny classifier, never a separate model call per message. They stay only if they beat plain retrieval in the evals.

Where the log lives and syncs is still open: see [research/history-storage.md](research/history-storage.md).

### The turn log format

What the web chat stores, defined in `packages/core/src/log.ts`. This is the least reversible part of Beep, so changes to it get a hand review.

**A turn** is one message:

```ts
{ id: "20261130-142305123-k3f9", at: "2026-11-30T14:23:05.123Z", role: "user", content: "…" }
{ id: "20261130-142311870-0qzm", at: "2026-11-30T14:23:11.870Z", role: "assistant", content: "…", re: "20261130-142305123-k3f9" }
```

- `id`: the UTC time it was written, to the millisecond (`YYYYMMDD-HHMMSSmmm`), then 4 base-36 characters, random for a new turn. Two browsers can write at the same moment without agreeing on anything first and still not collide. IDs sort as text in write order. An ID never changes and is never reused.
- `at`: when it was written, ISO 8601 in UTC: a message when it was sent, a reply when it finished. Code reads the time from `at`, never by parsing the ID.
- `re`: on a reply, the ID of the message it answers.
- `legacy`: only on migrated turns, the key they had before (`<day>#<index>`, or `<side thread id>#<index>`).

**The log** is every main-chat turn, ordered by `at` then `id`, except that a reply always sits right after the message it answers, so an exchange stays together even when two browsers' turns overlap in time. It's stored whole in IndexedDB (`log:all`, next to the packets), since a long chat outgrows localStorage's 5 MB. Turns are only added. The one removal is a delete you ask for (a day in the sidebar, or the whole chat); deleted IDs are remembered so a pull never brings them back.

**Side threads** keep their own turns, in the same shape, inside each thread in `threads.json`. Their tool records are keyed by the message's ID like the main chat's.

**Sessions** are derived, never stored. `sessionsOf(log)` starts a new session at a message 30 minutes or more after the turn before it; a reply never starts one. A session's id is its first turn's ID and its date is when it started, in local time, like `2026/11/30 (Mon) 14:23`. `currentSession` picks the session with the newest turn at or before `now`; a turn dated after `now` (from a clock that runs ahead) is ignored. Under 30 minutes old, it's live: its latest turns ride along raw as the profile says. Older, it's still the chat's latest context: only its last exchange rides along, with a line saying how long ago that was, so results, latest answers and open offers ("go", "do all that") survive a break. Turns without times (LongMemEval's, side threads' as the main chat searches them) never make a session current. `messagePrompt` and `buildPacket` take `now` and work this out themselves, so the web chat and the evals run the same rule. The chat's calendar-day headers and GitHub's day files are display only.

**Spans and links** (designed, not in code yet; the sorter will add them as their own records, so turns don't change). A span points into one turn: `{ turn: <id>, start, end }`, the characters `[start, end)` of its content, counted the way JavaScript counts string length, written `<id>:<start>-<end>`; a whole turn is `start: 0, end: content.length`. A link joins two spans: `{ kind: "continues", from: <span>, to: <span> }` says `from` carries on from the earlier `to`. A thread is a connected group of linked spans.

**Keys.** Everything that belongs to an exchange is keyed by its message's ID: the packet store in IndexedDB, whole tool records (`steps:<id>` and `steps:<id>:prefetch`), attached files, and a side thread's `parent` and `after` (which can name a reply's ID too).

**GitHub.** Each exchange is one file, `turns/<YYYY-MM-DD>/<id>.json`, holding both turns exactly as the log stores them, with the packet, model and tool records. The folder is a migrated turn's old day, else the UTC date in its ID, so every browser files it in the same place. A file is written once and never rewritten. Day files (`days/<date>.md`) are rebuilt for reading, and attached files go to `attachments/<date>/<id>-<name>`. A pull merges by ID: a turn whose ID this browser already has is skipped, so nothing comes in twice, and every other turn is added, so nothing is lost. Which exchanges are already in the repo is a list of IDs in `beep:github-synced-ids`, a key old builds don't know, so one still open in another tab can't write over it.

**Migration from day sessions.** History saved before this was one session per local calendar day, keyed `<day>#<index>`, in localStorage as `beep:history`. It becomes part of the log deterministically, so two browsers migrating the same synced history get the same IDs:

- Turn `i` of day `2026/11/27 (Fri)` gets `at` = midnight UTC that day minus 14 hours, plus `i` milliseconds. The real time was never saved. UTC+14 is the earliest time zone, so the stand-in comes before any real turn written that local day anywhere, and is never in the future.
- Its ID is that time plus 4 characters hashed from the day, role and content (FNV-1a, base 36), not random. Two browsers whose copies of a day differ get different IDs for the turns that differ, so a merge keeps both. A day id without a date is refused (every build wrote dated ones), so there's one answer per turn.
- `legacy` keeps the old key. A migrated day stays one session, dated with its old day id, so packets show those dates as before.
- Every load, `beep:history` is merged in if it's there, then removed once the log is saved. So an old build still open in another tab can keep writing it, and nothing it adds is lost. Merging is by ID, plus one rule for old exchanges: an old build moved local exchanges after pulled ones when it merged a pull, which changes their index and so their ID, so a migrated exchange with the same day, message and reply as one already here is the same exchange. If the log can't be saved, the old copy stays and the page says so. A log a preview build kept in localStorage (`beep:log`) is merged the same way.
- Side threads move the same way, with the thread's id in place of the day in the hash and the key (`<thread id>#<index>`), dated by the thread's day.
- Old keys still read: packets are rekeyed to IDs on load, IndexedDB tool records and files are read under the ID and then under the old key, and side threads' keys are rewritten. The old per-day sync record (`beep:github-synced`) becomes the list of synced IDs once.
- Old-format files in GitHub (`turns/<day>/<NNN>.json`, exchange NNN at index `(NNN - 1) × 2`) still pull, mapped by the same rule, so they land on the IDs the browser that wrote them gave them. One is fetched only when this browser has no synced turn with that old key, as before, and a deleted day's folder is never fetched. Old exports import through the same migration.

## The context packet

Built fresh every turn. The prompt order is fixed so the cached prefix never breaks:

1. **System prompt and tools.** Stable.
2. **Pinned rules,** word for word, the history notice and the trust note. Stable, cached across turns.
3. **The packet:** thread state for the threads this message touches (every claim cites a pointer to raw spans), registers including the model's own recent answers, and raw spans pulled in by retrieval and by pointers.
4. **Recent turns,** raw, as many as the profile's window says, so follow-ups never depend on retrieval.
5. **The new message.**

### Retrieval order

Search is the last resort. Most turns should be filled before anything is searched.

0. **Gate.** Before the history crosses the profile's threshold, there's no packet at all, just a normal chat. After it, a cheap gate decides whether this turn needs retrieval. A turn that needs nothing gets the rules, the recent turns and the new message. Always retrieving can score below never retrieving ([prefetch.md](research/prefetch.md)).
1. **Resolve.** A deterministic resolver turns follow-ups like "multiply it by 32" into a standalone query using the registers. Often the registers answer it outright and nothing needs searching. When it can't tell, it says "unsure" instead of guessing, and the turn falls back to plain search and the recent turns. A tiny trained resolver gets tested behind the rules, since rules alone miss about a third of follow-ups.
2. **Registers.** Rules, open loops and recent results go straight into the packet.
3. **Search what's left.** Hybrid BM25 plus embedding search over topic segments that a tiny online splitter makes as you chat. Each segment is indexed three ways: your words, the assistant's words, and both ([threader.md](research/threader.md)).
4. **Filter.** Drop anything marked rejected or superseded, boost label matches, rerank. A hit on a question pulls in its answer.
5. **Fit** the packet to budget with whole units: whole segments of history and whole functions or blocks of code. Drop whole units from the bottom rather than trimming them into snippets.

Files and lines:

- **A quoted line needs proof:** a path:line you typed, or an exact symbol match. Anything else comes in as the whole enclosing function or block plus a pointer.
- **Always fresh.** Files are re-read from disk every turn and checked against a hash, since they change under the chat.

Choosing what goes in:

- **Lean by default.** The packet holds only what this message needs, not a big budget filled up, and the recall slot catches anything it missed. Rules and the recent turns are protected; everything else is ranked by relevance and cut to fit.
- **Gated retrieval.** Once the gate says a turn needs it, cheap keyword or embedding search runs over all thread states and raw spans, so "that thing from earlier" still lands after a long tangent. Recency only boosts; it never decides alone.
- **Lookup, not a full index.** The packet never carries a list of every thread, which would grow and break caching. The model can search for any thread the packet missed.
- **Topic window.** While you stay on one topic, that stretch rides along like a normal chat. When the topic shifts, the old stretch drops out and the new topic's state and spans come in. A long single-topic stretch still gets a size cap. When it's unclear whether the topic shifted, keep going: a false shift that drops context mid-thought is worse than carrying a little extra. A message that touches two topics brings both.

The raw-turn window is the floor; whether a wider topic window adds anything on top of it is an open question to settle with evals, per model.

## Every packet source is also a tool

The packet is a head start, never the only path. Anything the builder can look up, the model can look up too, so when it thinks the packet is incomplete, irrelevant or wrong it can try for itself. A packet can be wrong because of how the message was phrased or because the resolver guessed wrong.

| Packet source | Matching tool |
| --- | --- |
| Topic labels | Look up spans by label |
| References and their resolution | Resolve a reference, or see what the resolver picked and why |
| Past questions and answers, open questions | Find the answer to an earlier question; list open questions and loops |
| Registers: rules, results, lists | Read a register |
| Chat history | Search the whole chat |
| Memory and facts | Search memory and facts |
| Files | Find, read and edit files |

Which of these tools a model gets is set in its profile, since a small model can drown in a long tool list.

Every packet carries a short fixed notice, one or two lines, saying that earlier chat history exists but was left out to fit the context, how far back it goes (since the log's first turn, so the line stays cacheable), and that the search tools can reach it.

### Trust note and item labels

Wrong context hurts more than none, especially for small models, so the packet says plainly what it is:

- **A trust note,** one fixed line: the packet is the builder's best guess at what's relevant, so don't rely on anything in it that looks wrong, and use the tools instead.
- **Labels on every item:** a confidence score, where it came from, its date, and why it was pulled in (for example "matched 'the deploy script'" or "open loop from Tuesday").

A blanket "don't trust this" could also make a model ignore good context, so the note is tested on and off per model, and stays in a profile only where it helps.

A tool call right after the packet marks a packet miss. Those calls are logged, so the evals can see what the packet should have held.

## Filling gaps mid-turn

A lean packet will sometimes miss something that matters. Three ways to catch it, most favoured first:

1. **Tool-result injection.** Every model API lets the harness write tool results, so a tool result is a legitimate way to slip in missing context. Don't depend on the model noticing its own gaps: the harness forces a recall call at the start of every turn and fills the result with whatever looks missing. When the model calls recall on its own, that's a bonus injection point. The recall tool's input is the model's own list of gaps, plus a harness check.
2. **Restart on a gap.** Watch the streamed thinking. If it signals a gap, stop, append the fact to the end of the packet so the cached prefix still holds, and start again. Cap it at one or two restarts per turn.
3. **Reviewer gate.** A second model with the big context checks the draft for missing pieces or broken rules before it goes out. Most expensive, so only on turns that matter.

A fast picker pipeline can race the main model: instant search first, then a cheap model picks what to inject.

The screen can show more than the model sees: the UI shows every thread in play, while the model gets only what the current message is about, plus whatever gets injected.

## Rules and hooks

Standing instructions are never lost to compaction, and the harness enforces them so the model doesn't have to remember.

- **A self-curating rules file.** Saying you want or hate something naturally ("always do X", "never do Y") turns it into a standing rule. You never write or curate the file yourself.
- **Hooks, not memory.** A rule like "always run this before you build" becomes a hook that fires automatically, like a git pre-commit hook. The model can forget all it wants; the step still runs.
- **Pinned rules.** Rules that can't be hooks (tone, style) go into every packet word for word. Never summarized, never decayed.
- **Scope.** If the wording clearly points at one project or clearly applies everywhere, it applies that way. If it could go either way, it asks once. Every rule can be turned off.
- **Visible and vetoable.** A small "added a rule" note shows when one is created, with one-tap undo.

Why this matters: after a compaction, a standing "run this before every build" rule was once silently dropped. Things broke in a way that wasn't obvious, and it took a while to track down.

## Open loops and the archive

Anything the assistant offers or says it will do becomes an open loop. Loops never get silently dropped, and you never have to say no.

- **There when they're taken up.** Every offer is tagged when it's written, so "go", "yes" or "now do all that" resolve against the open ones. "Go" takes up the newest reply's offer, or asks which if it made more than one. "All that" means every open offer this session, not just the latest. Loops show in the packet only when the message takes them up, so other turns don't pay for them.
- **Ignoring isn't no.** You might have interrupted before hearing it, or skimmed past it. In voice the harness knows where you cut in, so anything after that was never heard.
- **Brought up gently.** Unseen offers come back once, bundled, at a natural break, then live in the sidebar.
- **Last call, then archive.** After one or two unanswered mentions: "Last time I'll bring this up. If you don't say anything, I'll archive it." One tap keeps it. Silence archives it, which is reversible, never a delete. There is no snooze.
- **The archive stays searchable.** Circling back to something already explored gets "we dug into this on the 12th and landed on X; want a quick recap, or start fresh?" Starting fresh blocks that archived material from the packet for that topic until you ask for it, so old conclusions don't leak back in.
- **Doing nothing means archive.** Loops, threads and whole projects you don't engage with fade from view on their own. Nothing is ever deleted, and the model still searches the archive.

## Never blocking

- **Quick answers stay inline.** Anything that needs tools or more than a few seconds becomes a background job: the front model says "on it", keeps talking, and results post into the thread they came from.
- **Conversation comes first.** Talking or interrupting never cancels running work, and you can cut in mid-reply, in text or voice, without losing anything.
- **The front model is a strong conversational model,** not a thin router, with general tools (web search, page fetch, recall, background jobs). Tagging, linking and packet building are cheap side work that runs before each turn or in the background, out of its way.

## Chat screen

- One input box plus history. No conversation list, no busy panels.
- **Optional sidebar:** in play now, active projects, open loops. Opening a project shows a status page, not old chats: where it stands, where you left off, what's unsettled, each point linked back to the moment it came from. Archived stays hidden behind a toggle.
- **Status lines, not titles.** Each says exactly where a thread stands, and is rewritten as the thread moves.
- **Side threads.** Branch any topic into its own conversation. Optional and never suggested. A side thread's packet is anchored to the message it forked from, and whatever it settles flows back into the main thread state.
- **Welcome back.** After a long gap, the first message reads like a friend catching up, not a dashboard. It names the top two or three open threads, folds the rest into "plus a couple other things", and adds one wildcard: an older unresolved thread, rotated each time, brought back with a fresh angle rather than a nag.
- **Dig mode.** Full search through everything, tucked away but always there.
