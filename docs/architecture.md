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
| Raw-turn window | How many recent turns always ride along word for word (1 on every shipped profile: the assistant's last reply) |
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
- **State files and status lines are a cache.** Every claim in them points back at a span, so drift can be caught. Thread state keeps a timeline: what was decided, what got rejected or replaced, and what you changed your mind to, each with a date and a pointer, so it knows where you landed and not just what you once said. Status lines are built this way: the reply model writes one per thread on the hidden topics line (`area / thread: where it stands`), it's saved with the names on the user turn, the newest wins, and every older one stays in the thread's timeline pointing at its turn.
- **Registers.** Results, lists, rules and the model's own recent answers are tagged when a turn is written, and open offers are kept in the offers ledger as replies make them, so "go", "yes" or "now do all that" resolve deterministically, and the model stays consistent with what it already said.
- **Multi-label topics.** A message can carry several topic labels, since one message often touches more than one subject. Built as nested `area / thread` names the reply model writes on a hidden last line (core's `topics.ts`): look-alike names merge, and each thread goes active, quiet, then archived by time since it last came up, or archives at once when marked done. Turns from before that stay untagged.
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
- `topics`: only on a user turn, the `area / thread` names (with status lines) its reply named on its hidden topics line. Set once, with the reply; not part of a migrated turn's hashed tag.
- `voice`: `true` on a turn said in a voice call (dictated, or a reply read aloud); absent means typed. Set when the turn is written. Nothing sets it yet: the field is there so voice marks fit the format without changing it.

**The log** is every main-chat turn, ordered by `at` then `id`, except that a reply always sits right after the message it answers, so an exchange stays together even when two browsers' turns overlap in time. It's stored whole in IndexedDB (`log:all`, next to the packets), since a long chat outgrows localStorage's 5 MB. Turns are only added. The one removal is a delete you ask for (a day in the sidebar, or the whole chat); deleted IDs are remembered so a pull never brings them back.

**Side threads** keep their own turns, in the same shape, inside each thread in `threads.json`. Their tool records are keyed by the message's ID like the main chat's.

**Sessions** are derived, never stored. `sessionsOf(log)` starts a new session at a message 30 minutes or more after the turn before it; a reply never starts one. A session's id is its first turn's ID and its date is when it started, in local time, like `2026/11/30 (Mon) 14:23`. `currentSession` picks the session with the newest turn at or before `now`; a turn dated after `now` (from a clock that runs ahead) is ignored. Under 30 minutes old, it's live: its latest turns ride along raw as the profile says (the last reply, on every shipped profile). Older, it's still the chat's latest context: its last turn still rides along (never more than the profile's raw window), with a line saying how long ago that was, so results and latest answers survive a break. Open offers ("go", "do all that") don't depend on it: they come from the offers ledger, from any session or day. Turns without times (LongMemEval's, side threads' as the main chat searches them) never make a session current. `messagePrompt` and `buildPacket` take `now` and work this out themselves, so the web chat and the evals run the same rule. The chat's calendar-day headers and GitHub's day files are display only.

**Spans and links** (designed, not in code yet; the sorter will add them as their own records, so turns don't change). A span points into one turn: `{ turn: <id>, start, end }`, the characters `[start, end)` of its content, counted the way JavaScript counts string length, written `<id>:<start>-<end>`; a whole turn is `start: 0, end: content.length`. A link joins two spans: `{ kind: "continues", from: <span>, to: <span> }` says `from` carries on from the earlier `to`. A thread is a connected group of linked spans.

**Keys.** Everything that belongs to an exchange is keyed by its message's ID: the packet store in IndexedDB (with the reply's call log and any waiting plan), whole tool records (`steps:<id>` and `steps:<id>:prefetch`), attached files, a side thread's `parent` and `after` (which can name a reply's ID too), remembered notes and their removal marks (`<id>|<topic>|<value>`), offers in the offers ledger (`<reply id>/<n>`), where a background job's record shows (`after`), and the sidebar's jump targets. A topic's done mark records the chat's last turn ID when it was made (`turn`); a mention in a turn written after it (a larger ID, since IDs sort in write order) counts as after the mark, in the same session or after a break. Marks saved with a session's ID and length move to the turn they stood at on load. Every passage the packet and `search_history` show names its turn the same way, `role [<turn id>]: …`, so the model can point at it and read around it (below); a turn without an ID (the evals' benchmark chats) gets an opaque hash of its place instead, since session ids there can name the answer.

**GitHub.** Each exchange is one file, `turns/<YYYY-MM-DD>/<id>.json`, holding both turns exactly as the log stores them, with the packet, model and tool records. The folder is a migrated turn's old day, else the UTC date in its ID, so every browser files it in the same place. A file is written once and never rewritten. Day files (`days/<date>.md`) are rebuilt for reading, and attached files go to `attachments/<date>/<id>-<name>`. A pull merges by ID: a turn whose ID this browser already has is skipped, so nothing comes in twice, and every other turn is added, so nothing is lost. Which exchanges are already in the repo is a list of IDs in `beep:github-synced-ids`, a key old builds don't know, so one still open in another tab can't write over it.

**The offers ledger** (`packages/core/src/loops.ts`) is every offer a reply made, in the order they were made, each with what happened to it. It's derived from the log (`rebuildLedger(log, taps)` rebuilds it), except for the user's taps, which only it holds. One offer:

```ts
{
  id: "20261130-142311870-0qzm/0",     // the reply's turn ID, then its place among that reply's offers
  turn: "20261130-142311870-0qzm",     // the reply that made it
  text: "Want me to draft a short email to your landlord?",
  at: "2026-11-30T14:23:11.870Z",      // when the reply was written (absent for turns without times)
  date: "2026/11/30 (Mon) 14:23",      // its session's date, as the packet shows it
  landed: "That's past the 7 days your lease allows.",  // the reply's first line, for "we dug into this"
  own: ["draft", "email"],             // offer words found nowhere else in the reply or the message before it
  events: [
    { status: "open", at: "2026-11-30T14:23:11.870Z", turn: "20261130-142311870-0qzm" },
    { status: "carried", at: "…", turn: "<user turn whose packet carried it>" },
    { status: "mentioned", at: "…", turn: "<reply that brought it back>" },
    { status: "kept", at: "2026-11-30T18:02:00.000Z", after: "<last turn the ledger had read>" },
    { status: "taken", at: "…", turn: "<the message>", span: ["<offering reply>", "…every turn after it…"] }
  ]
}
```

- **Events are only added.** A status is never worked out again from the history: what an offer is now is its events read in order. `open` starts every record; `taken`, `declined`, `archived` and `dismissed` close it; `reopened`, or `kept` on an archived one, opens it again. `made-again`, `carried`, `mentioned`, `last-call`, `unheard`, `rejected` and `circled` are the lifecycle's own bookkeeping (below). `kept`, `unkept`, `fresh`, `unfresh` and `reopened` are the user's taps; a tap carries `after`, the last turn the ledger had read, so a rebuild replays it at the same place. `turn` is the turn that caused an event: a turn ID, or `<session id>#<index>` for turns without IDs (the evals'). A `taken` from "go" or "do all that" carries `span`: the reply that put the offer on the table and every turn after it up to the message, since taking an offer up means it with whatever was asked or changed since.
- **The ledger as a whole** is `{ version: 1, offers, seen, walk, unplaced? }`. `seen` is the last turn read, how many main-chat turns that makes and its session; an update (`updateLedger`) reads only the turns after it. If that turn is gone or has moved (a pull brought in older turns, a turn was deleted), it rebuilds from the log with its taps instead. `walk` is what carries from one turn to the next (the session count, the last reply's offers, what the last packet carried, and each reply with offers still open, newest last, which is what "go" binds to). `unplaced` keeps taps whose offer a rebuild didn't find. Caught up turn by turn, it equals one rebuilt from the whole log with the same taps; a test holds it to that.
- **Finding offers** is one function, `detectOffers(reply)`: word cues for now ("want me to", "should I", "I can also"…), with a classifier to replace it.
- **Where it lives:** IndexedDB next to the log (`offers:all`), `offers.json` at the top of the GitHub repo (uploaded whole when it changed, only after a pull merged the repo's: their taps are replayed on a rebuild from the merged log), and `offers.json` in the CLI's folder. A chat from before the ledger gets one built from its log on first load, with its old taps (`beep:loop-marks`) moved in as events (keep and start fresh from when the offer was made, as they counted; a reopen right after the close it undid), and the old taps removed once it's saved. The web chat, its side threads, the CLI and the evals all read offers through core's `turnView`, which catches the ledger up (or builds one from the history when there's none, as in the evals).

**Migration from day sessions.** History saved before this was one session per local calendar day, keyed `<day>#<index>`, in localStorage as `beep:history`. It becomes part of the log deterministically, so two browsers migrating the same synced history get the same IDs:

- Turn `i` of day `2026/11/27 (Fri)` gets `at` = midnight UTC that day minus 14 hours, plus `i` milliseconds. The real time was never saved. UTC+14 is the earliest time zone, so the stand-in comes before any real turn written that local day anywhere, and is never in the future.
- Its ID is that time plus 4 characters hashed from the day, role and content (FNV-1a, base 36), not random. Two browsers whose copies of a day differ get different IDs for the turns that differ, so a merge keeps both. A day id without a date is refused (every build wrote dated ones), so there's one answer per turn.
- `legacy` keeps the old key. A migrated day stays one session, dated with its old day id, so packets show those dates as before.
- Every load, `beep:history` is merged in if it's there, then removed once the log is saved. So an old build still open in another tab can keep writing it, and nothing it adds is lost. Merging is by ID, plus one rule for old exchanges: an old build moved local exchanges after pulled ones when it merged a pull, which changes their index and so their ID, so a migrated exchange with the same day, message and reply as one already here is the same exchange. If the log can't be saved, the old copy stays and the page says so. A log a preview build kept in localStorage (`beep:log`) is merged the same way.
- Side threads move the same way, with the thread's id in place of the day in the hash and the key (`<thread id>#<index>`), dated by the thread's day.
- Old keys still read: packets, note marks, loop taps (before they moved into the offers ledger) and job records are rekeyed to IDs on load (note marks pulled from another device too), IndexedDB tool records and files are read under the ID and then under the old key, and side threads' keys are rewritten. A user turn's `topics` come along, and a side-thread turn that saved its own day is dated by that day instead of the thread's. The old per-day sync record (`beep:github-synced`) becomes the list of synced IDs once.
- Old-format files in GitHub (`turns/<day>/<NNN>.json`, exchange NNN at index `(NNN - 1) × 2`) still pull, mapped by the same rule, so they land on the IDs the browser that wrote them gave them. One is fetched only when this browser has no synced turn with that old key, as before, and a deleted day's folder is never fetched. Old exports import through the same migration.

## The context packet

Built fresh every turn. The prompt order is fixed so the cached prefix never breaks:

1. **System prompt and tools.** Stable. Both come from core (`systemPrompt`, `toolDefs`), so the web chat and the evals send the same ones.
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
- **Time-aware fallback.** When a message names a time ("yesterday", "last night", "this morning", "earlier today", "on Monday", "2 hours ago") and nothing in past chats matched its words, the packet carries a digest of that stretch instead: each reply written then, with the message it answered, both cut short, with the reply's turn ID, oldest first, within one search's size, and a line saying where to read on when it's cut (core's `when.ts`, from the turns' times, no model calls). Turns without times can't be placed, so the evals' benchmark chats never get one.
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
| Past tool calls | Open one's whole result by ID |

Built so far: `search_history` (chat history; given a turn ID instead of a query, it reads the chat word for word: `around` the turn with `before` and `after` counts, 3 by default, or `from` one turn ID `to` another, oldest first, cut to one search's size, `searchResults` × `segmentTokens`, with a line saying where to read on; core's `rangeOf`, `readTurns` and `runLookup`, so the web chat, the CLI and the evals dispatch it the same way), `find_code` (files), `read_registers` (standing rules, open offers and questions with when they were made, the numbers in recent replies, rejected answers and updated facts, the model's latest answers) and `resolve_reference` (what a follow-up like "go" or "it" points at, and why, or that it's unclear) and `read_tool_result` (what a past tool call returned, below). Each runs the same function, on the same view of the turn, that the packet builder uses for that source, so the tool and the packet agree. The rest of the table has no tool yet.

### Past tool results: pointers, not payloads

Every turn's tool calls are saved whole, but what they returned never joins the chat search: a web page shares words with everything and would outrank the conversation. A reply the packet quotes brings one line per call behind it instead (core's `toolresults.ts`):

```
- [k3f9/3] 2026/12/01 (Tue) 14:30 $ npm test → 2 failed, 41 passed: "uploads a shard", "retries"
- [k3f9/4] 2026/12/01 (Tue) 14:31 $ cat src/upload.ts → const LIMIT = 10; · modified since: /repos/app/src/upload.ts
```

- **The ID** is the reply's, then the call's place in that turn. `read_tool_result` opens the whole result by it, a packet's worth at a time; a reply's ID alone lists its calls, and no ID lists the latest reply's.
- **The gist** depends on the tool: a test run's totals and failing tests, a page's title, else the first lines and the size. No model calls.
- **Out of date?** The line says when the call ran, and names any file in the command that was modified after it. The model decides whether to open the old result or run it again.
- **Later test runs side by side.** Under a test run goes the latest test run since, anywhere in the chat, with its own command and result (`↳ latest test run since: …`), so an old failure never reads as the current state. Beep doesn't say the two ran the same tests: a pass under jsdom and a fail in the browser are both facts, and the model compares the commands. No room for both lines, neither shows.
- **What's left out:** Beep's own lookups, and every call behind an answer the user rejected. At most `toolPointers` lines a reply (3 on claude), the ones sharing words with the message first, and only in the room the packet has left, so pointers never push history out.
- **Off on small-local:** no lines and no tool, since neither is tested on a 1.7B model.

Which of these tools a model gets is meant to be set in its profile, since a small model can drown in a long tool list. Today every profile with tool rounds gets them all.

Every packet carries a short fixed notice, one or two lines, saying that earlier chat history exists but was left out to fit the context, how far back it goes (since the log's first turn, so the line stays cacheable), and that the search tools can reach it.

### Trust note and item labels

Wrong context hurts more than none, especially for small models, so the packet says plainly what it is:

- **A trust note,** one fixed line: the packet is the builder's best guess at what's relevant, so don't rely on anything in it that looks wrong, and use the tools instead.
- **Labels on every item:** a confidence score, where it came from, its date, and why it was pulled in (for example "matched 'the deploy script'" or "open loop from Tuesday").

A blanket "don't trust this" could also make a model ignore good context, so the note is tested on and off per model, and stays in a profile only where it helps.

A tool call right after the packet marks a packet miss. Those calls are logged, so the evals can see what the packet should have held.

## Filling gaps mid-turn

A lean packet will sometimes miss something that matters. Three ways to catch it, most favoured first:

1. **Tool-result injection.** Every model API lets the harness write tool results, so a tool result is a legitimate way to slip in missing context. Don't depend on the model noticing its own gaps: the harness makes the packet's own lookups as tool calls at the start of every turn (core's `messagePrompt` prefetch). When the model calls recall on its own, that's a bonus injection point. **Built:** core's `recall` tool takes the model's own list of gaps and runs each through the turn's `search_history` function, results grouped by gap. The whole result is one search's worth of units (the profile's `searchResults`, split across the gaps, so at most that many gaps a call), so it fits wherever a search does. The web chat and the eval reader both offer it beside `search_history`. A line in the history notice telling the model to list everything it's missing in one recall call before answering is behind the profile's `recallHint`, off in both shipped profiles until a dev-slice run shows what it does to accuracy, searches and tokens. Not built: a harness check on the gaps.
2. **Restart on a gap.** Watch the streamed thinking. If it signals a gap, stop, append the fact to the end of the packet so the cached prefix still holds, and start again. Cap it at one or two restarts per turn. **Not built:** it needs streaming (below).
3. **Reviewer gate.** A second model checks the draft for missing pieces or broken rules before it goes out. **Built, off by default:** with "Check replies before showing them" on in the web chat's Settings, core's reviewer prompt goes to Haiku with the pinned rules, the user's message and the draft, and asks only whether the draft breaks a standing rule or misses something the user asked for. On a yes, the main model gets one revision pass: the turn's first messages, the draft as its reply, then the note inside an `<automated_check>` tag, framed as another model's opinion that isn't from the user and can't ask for anything new, since the draft can quote a web page or a file and the note can repeat it. The pass gets only the lookup tools (`search_history`, `recall`, `find_code`) and keeps what the user OK'd earlier in the turn. Both calls go through the hourly spending cap, and a failed check or the cap shows the draft. The reviewer sees no history, so it's cheap but can't catch a missing fact the user didn't ask about. It runs on every turn while on, not just turns that matter: picking those is open.

### Restart on a gap: what it would take

Not built. The pieces, roughly in order:

- **Streaming in every entry point.** The web chat's loop and the eval reader both send whole requests today. Both would move to streamed responses (`stream: true` and its server-sent events in the browser, the SDK's stream in the evals), through one shared loop in core so the two can't drift. Usage arrives in the stream's start and delta events, so the cost meter and the spending cap would read it from there.
- **Thinking to watch.** No call turns thinking on yet. It would need to, and the thinking the API returns may be a summary, so a gap signal could be lost or blurred.
- **A gap detector,** shared core code: cue phrases in the thinking ("I don't have", "not in the packet", "they mentioned earlier") or a tiny classifier, run as deltas arrive. Tuned on recorded thinking with a false-alarm rate next to its hits, since every false alarm pays for a wasted partial answer.
- **The restart.** Abort the stream, run the gap through the turn's search (recall's code), append the result after the message so the cached prefix holds, and send again. At most one or two restarts a turn, each billed for the tokens it streamed before the stop.
- **Evals.** The reader loop would stream too, and a run would count restarts and what they cost. The subagent backend can't stream, so it would stay without them.

Recall covers the same gap when the model notices it and calls the tool, so restarts only pay off where a model guesses instead of asking. Measure how often that happens (a wrong answer whose thinking named the gap) before building any of this.

A fast picker pipeline can race the main model: instant search first, then a cheap model picks what to inject.

The screen can show more than the model sees: the UI shows every thread in play, while the model gets only what the current message is about, plus whatever gets injected.

## Rules and hooks

Standing instructions are never lost to compaction, and the harness enforces them so the model doesn't have to remember.

- **A self-curating rules file.** Saying you want or hate something naturally ("always do X", "never do Y") turns it into a standing rule. You never write or curate the file yourself.
- **Hooks, not memory.** A rule like "always run this before you build" becomes a hook that fires automatically, like a git pre-commit hook. The model can forget all it wants; the step still runs. The model makes one with the `add_hook` tool, from a sentence the user just wrote, and the user is asked before it's added; the web app's shell runs it before or after any command that matches, with the same permission asks as the command, and shows it under that message with one-tap off and remove.
- **Pinned rules.** Rules that can't be hooks (tone, style) go into every packet word for word. Never summarized, never decayed.
- **Scope.** If the wording clearly points at one project or clearly applies everywhere, it applies that way. If it could go either way, it asks once. Every rule can be turned off.
- **Visible and vetoable.** A small "added a rule" note shows when one is created, with one-tap undo.

Why this matters: after a compaction, a standing "run this before every build" rule was once silently dropped. Things broke in a way that wasn't obvious, and it took a while to track down.

## Open loops and the archive

Anything the assistant offers or says it will do becomes an open loop. Loops never get silently dropped, and you never have to say no.

- **There when they're taken up.** Every offer goes in the offers ledger when the reply that makes it is written, so "go", "yes" or "now do all that" resolve against it. Both mean the latest offer, not every offer ever made: they bind to the open offers of the newest reply that made any and still has some open, from any session or day. A reply with no offers in between changes nothing: reply A offers X, the user asks something, reply B answers with no offers, and "do all that" takes X only. A reply that offered X, Y and Z: "do all that" takes all three, "go" asks which. An offer from a reply the user rejected ("no, that's wrong") is never bound. Taking an offer up means it with whatever was asked or changed since (A offers X; "also add Y"; B: "sure, X with Y"; "go" means X with Y), so the packet carries the offering reply and every turn after it up to the message, word for word and oldest first, apart from the last reply that rides along raw anyway; past the packet budget the oldest turns after the reply go first. Outside a natural break, loops show in the packet only when the message takes them up, so other turns don't pay for them.
- **Ignoring isn't no.** You might have interrupted before hearing it, or skimmed past it. In voice the harness knows where you cut in, so anything after that was never heard.
- **Each offer has a state:** open, taken up, declined or archived, plus each time it was brought back. Silence is never a yes: only a clear act closes one, and every close can be undone (Reopen in the sidebar). "Go" with one offer on the table and "do all that" take offers up. So does the message right after the offer, or after a reply that brought it back, when it opens with a yes-type word ("yeah", "sure", "do", "let's") and names two of the offer's own words, ones found nowhere else in that reply or in the message before it ("yeah draft that email"). An offer with fewer than two such words closes only on a plain "go" or "yes". A short "no" turns it down; a longer "no, …" only when it names the offer, since it's usually correcting the answer. The same offer made again while it's still open stays one loop. All of it is recorded in the offers ledger as each turn comes in (core's `loops.ts`), with no model calls, so the evals see what the app does. Side threads aren't part of it, and nothing said in a side thread takes up the main chat's offers.
- **Brought up gently.** An open offer comes back once, bundled with up to two others, at a natural break: the first message of a new session, or a message of three or more words that shares none with the last exchange. The packet gets a short line saying the model may mention them in one sentence if it fits, without asking for a yes or no. Never twice in one session, and never in a side thread. It counts as brought up only when the reply uses half the offer's words.
- **Last call, then archive.** After one unanswered mention, the next break's line asks the model to say it's the last time and that silence archives it. That reply gets a one-tap "keep it". The next message that doesn't take it up archives it, which is reversible, never a delete. Talking over that reply in a voice call isn't silence: it doesn't archive, and the mention doesn't count. An offer whose reply skipped it at two breaks, or that nothing has made or brought back in three sessions, archives quietly too, so old offers don't pile up. There is no snooze.
- **The archive stays searchable.** A message that shares an archived offer's words gets "we dug into this on <date> and landed on <the first line of that reply>", and the model offers a quick recap or starting fresh. There's no tap for "start fresh" under replies any more (removed Dec 2026: the chips were noise); a start-fresh event already in the ledger still masks the offer's two turns (the message and the reply that made it) in the packet and that turn's search, keeping the rest of their unit, until a message asks for it ("recap", "remind me", "what was…", "again"), so old conclusions don't leak back in. Bringing it back from the archive ends the masking.
- **Doing nothing means archive.** Loops, threads and whole projects you don't engage with fade from view on their own. Nothing is ever deleted, and the model still searches the archive.

## Turns that outgrow the window

Every turn runs core's `runTurn`, in the web chat, the CLI and the eval reader alike. A turn never stops for room:

- **Fresh contexts.** When the next round won't fit, the turn carries on in a fresh context with the packet, the message, a `checkpoint` call carrying each earlier call with a one-line gist of what it returned, and the round it was on. You see one reply. After 4 fresh contexts it stops and asks whether to go on.
- **Small windows manage themselves** (small-local): the model is told its window is small, sees a budget line each round, can `checkpoint` itself, and can `plan` a bigger request so each step runs in its own fresh context and ends with a one-to-three-line `done`. A tool output too big for the window is saved to `/tmp/out` and the model gets its start and end.
- **The next turn sees what this one did.** The call log is saved with the turn and arrives in the next one as a `recent_calls` call, so "continue" picks up instead of starting over.

## Never blocking

- **Quick answers stay inline.** Anything that needs tools or more than a few seconds becomes a background job: the front model says "on it", keeps talking, and results post into the thread they came from. In the web chat today that's a long shell command: the model starts it with `background: true`, the result is posted when it ends, and the model sees it with the next message rather than being woken for it.
- **Conversation comes first.** Talking or interrupting never cancels running work, and you can cut in mid-reply, in text or voice, without losing anything.
- **The front model is a strong conversational model,** not a thin router, with general tools (web search, page fetch, recall, background jobs). Tagging, linking and packet building are cheap side work that runs before each turn or in the background, out of its way.

## Chat screen

- One input box plus history. No conversation list, no busy panels.
- **Optional sidebar:** in play now, active projects, open loops. Opening a project shows a status page, not old chats: where it stands, where you left off, what's unsettled, each point linked back to the moment it came from. Archived stays hidden behind a toggle. Built for threads: tapping one shows its status line, its last exchange, the open offers from its replies, and its status lines newest first, each jumping to its turn; tapping an area lists its threads with their status lines.
- **Status lines, not titles.** Each says exactly where a thread stands, and is rewritten as the thread moves.
- **Side threads.** Branch any topic into its own conversation. Optional and never suggested. A side thread's packet is anchored to the message it forked from, and whatever it settles flows back into the main thread state.
- **Welcome back.** After a long gap, the first message reads like a friend catching up, not a dashboard. It names the top two or three open threads, folds the rest into "plus a couple other things", and adds one wildcard: an older unresolved thread, rotated each time, brought back with a fresh angle rather than a nag. Built in core (`welcomeBack`): after 8 hours (a setting) the packet gets a note with the three newest active threads and their status lines, a count of the rest, and the quiet thread after last time's wildcard. No extra model call; the reply decides whether it fits.
- **Dig mode.** Full search through everything, tucked away but always there. Built as a search button in the sidebar running core's `searchResults`, the search behind the packet and `search_history`, over everything, side threads and archived topics included.
