# Keeping the search index between messages

December 12, 2026. [history-scale.md](history-scale.md) found that every message rebuilt the keyword index from the whole history: about half of each message's time, growing in a straight line. Now the index is kept between messages (`packages/core/src/history-index.ts`), grows with the chat, and is saved next to the log. Short version, at 11.2M tokens of history on 2 cores:

- The keyword search goes from about 4 s to about 50 ms per message, and a whole message from 5.2 s to 1.3 s.
- A message still costs about 0.11 s per million tokens, from other work that still reads the whole history on every message (the about-you lines, the notes and the registers). That's the next fix.
- Opening the app with a saved index skips the 5 s index build: the index loads in 0.2 s. The first message after opening still embeds every user turn again (about 6 s at 11M), since embeddings aren't saved.
- Search results are unchanged: 100 dev-slice packets hash the same before and after, and the empty-rate eval gives identical numbers.

## How history is stored and loaded today

The index has to fit how each surface actually holds history, so this was read off the code first.

| | Where the history lives | How it's loaded | When it's saved | What triggers a search |
| --- | --- | --- | --- | --- |
| Web app | IndexedDB, one value (`log:all`, the whole turn log as an array). Attachments and whole tool records are per-turn keys; packets and the offers ledger are one value each | Once, whole, when the page opens (`openLog`); older copies (per-day history, a preview build's log) are merged in by ID | Whole, after every change (`saveChat`) | A sent message (`sendTurn` → `messagePrompt` → `buildPacket`), a side-thread message, a search_history call, dig mode's search box |
| GitHub sync (web) | One JSON file per exchange, `turns/<date>/<id>.json`, plus day markdown | A pull lists the repo tree, fetches only files whose turn ID isn't local, 20 at a time in parallel, then merges them into the log, which is always sorted by time and ID with each reply after its message (`mergeTurns`, `orderLog`) | A sync commits what isn't in the repo yet | Nothing directly: a pull changes the log, and the next search sees it |
| CLI | `~/.beep/log.json`, one file | Once, whole, at start (`openFolder`) | Whole, after every turn (written to a temp file, then renamed) | Each turn, through the web app's own `sendTurn` |
| Evals | The dataset file (LongMemEval, BEAM) | Each question's sessions at once (`loadLongMemEval`) | Never | Each question's packet, and any search_history call the reader makes |

What that means for the index:

- **The full history is assembled on every message.** Sessions aren't stored: `sessionsOf(log)` splits the log at 30-minute gaps on every message, and a session's ID is its first turn's ID. Fetch order never matters, since the log is sorted before sessions are cut.
- **Turns are never edited, but they are deleted and inserted.** A message, a sidebar day or the whole chat can be deleted (`forget`), and a pull can insert older turns into the middle of the log, which re-cuts the sessions around them (two can merge, one can split). "Start fresh" on an archived offer masks those turns' text in search (`maskTurns`), and side threads join the searched history as extra sessions.
- **The web app and the CLI don't share a log today.** The CLI writes the same `days/` and `turns/` files locally but never pulls from or pushes to GitHub. So each keeps its own index next to its own log. If they ever share one (through GitHub or the hosted service in [history-storage.md](history-storage.md)), each index catches up the same way it does after a pull: on the next search, sessions that changed or are new get indexed, sessions that are gone get dropped.

## What changed

**Raw counts, scored at search time.** BM25 needs IDF (how rare a word is among the units searched) and the average unit length, both corpus totals. The index keeps only raw counts: per word, the units holding it and how often (pairs in a `Uint32Array`), and each unit's length. IDF and the average are worked out per search over exactly the units being searched, with the same arithmetic as `Bm25` (both now call `idfOf` and `termScore` in `bm25.ts`). So a unit added later, or an index loaded from storage, scores to the bit what a fresh build would.

**Per session, checked on every search.** Each session's units are kept with the texts they were cut from. On every search, each session in the history is checked against what was indexed (its texts by reference, which costs one comparison per turn; or, right after loading from storage, a 53-bit hash of its ID, date, roles and texts). Then:

- A session that matches is used as is.
- A session that changed (a delete inside it, older turns pulled into it, a masked turn, a split or merge at a gap) is cut into units again and only its units are indexed again. Deleting a whole day or session just drops its units. Every other session is untouched.
- The growing session (the current one, cut where the raw turns start) only indexes its new units: units are cut greedily from the front, so every unit but the last comes out the same, and the index re-indexes from the last unit on. The test checks that against a fresh build after every turn.
- Dropped units stay as dead entries until they outnumber live ones, then the index is compacted.

This is the per-turn-ID delete design in the form the units allow: a unit is a run of exchanges inside a session, so the smallest exact patch is the session a turn sits in, and that's what gets re-cut. A dropped unit's counts stop counting the moment it's dropped, because IDF and lengths are summed over live units at search time; nothing is subtracted, so nothing can drift. A full rebuild remains only for a saved copy that doesn't fit.

**One code path.** `searchUnits` is the only reader, and every entry point already goes through it: the packet, search_history, recall, dig mode, side threads, the CLI and every eval. The index is shared per search setup (segment size, stemmer, gate key), so the evals run exactly the app's code, with the app's settings.

**Saved next to the log.** The web app keeps the bytes in IndexedDB (`search-index`, next to `log:all`), the CLI in `search-index.bin` next to `log.json`. Each saves after a turn when a search changed the index; the CLI writes a temp file and renames it, and IndexedDB writes are atomic. The bytes carry a stamp (a format version, plus a hash of what the tokenizer, both stemmers, the unit cutter and the gate key make of a sample text) and a checksum. A copy that's missing, cut short, damaged or from another version is thrown away and the first search builds the index from the log. A delete updates the index at once, so the next save doesn't keep deleted words.

**Not synced to GitHub.** It's derived from the log; it's about as big as the history itself (table below); it's tied to the build's tokenizer and settings; and a binary that changes every turn would grow the repo's git history by its whole size on every sync.

Not changed: the search, the packet, the profiles, the embeddings. The other keyword indexes (the tally's per-sentence index on counting questions, the about-you lines' index) are still built per message; they're in the next-bottleneck list below.

## Correctness

- **Tests** (`packages/core/test/history-index.test.ts`) hold the kept index to the old build (three fresh `Bm25` indexes, kept in the test as the reference) on every result, ceiling and IDF, compared exactly: grown a session at a time, then a turn at a time on a live session with a turn long enough to split; edited, deleted, reordered, duplicated, redated and emptied histories; a turn log where deletes and a pulled-in older exchange split and merge sessions (and only the touched session is re-indexed); saved and loaded, including from an unaligned buffer and after a session changed since the save. A cut-short, bit-flipped, empty or other-version copy is refused. Whole packets match byte for byte from a fresh, a grown and a loaded index. A CLI test saves the index after a turn, damages it, and checks the next turn still finds the right history and saves a good copy.
- **Dev slice** (`scale-bench.ts --check 50`): all 50 dev questions on both shipped profiles (claude, small-local), each packet and its whole ranked hit list (unit IDs, fused scores, confidences, absolute scores, gate features) built three ways: a fresh index, one grown session by session, and one saved and loaded. All 100 identical. Their SHA-256 digests also match the same check run on `main` before this change, so search results didn't move.
- **Quality**: `evals/loop/empty-rate.ts --json` on `main` and on this branch: byte-identical output (every tier's empty rate, false inclusions, tokens and precision, both profiles).

## Speed

`evals/loop/scale-bench.ts` stacks LongMemEval_S histories into one (the _M cut from PR #97 wasn't available here; LongMemEval_S stacked 10, 20, 40 and 80 times gives 1.4M, 2.8M, 5.6M and 11.2M tokens by `estimateTokens`, matching the first write-up's sizes). Stacked _S histories repeat some sessions across questions, renamed, so a few words are more common than in a real chat. It calls `buildPacket` on the claude profile with the real embedder, the way the web chat and the CLI call it: with an offers ledger passed in. Each tier ran in its own process on 2 cores of an Intel Xeon at 2.30 GHz, Node 22.23. The same script ran on `main` (it skips the index rows there). A second run of the new build came out 5 to 15% slower across the board; the tables use the first run, and the ratios hold in both.

### Every message after the first

Nine messages (eight questions from the stack and one counting question), embeddings cached:

```mermaid
xychart-beta
  title "Seconds per message, median"
  x-axis "History (million tokens)" [1.4, 2.8, 5.6, 11.2]
  y-axis "Seconds" 0 --> 6
  line [0.56, 1.12, 2.41, 5.16]
  line [0.14, 0.28, 0.57, 1.26]
```

Top line: before. Bottom line: after.

| History | Before: median | Before: worst | After: median | After: worst | Keyword search before | Keyword search after |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4M tokens | 558 ms | 615 ms | 138 ms | 184 ms | 420 ms | 6.6 ms |
| 2.8M | 1,125 ms | 1,286 ms | 284 ms | 359 ms | 871 ms | 14.7 ms |
| 5.6M | 2,409 ms | 2,901 ms | 570 ms | 734 ms | 1,614 ms | 22.2 ms |
| 11.2M | 5,163 ms | 5,757 ms | 1,258 ms | 1,513 ms | 3,975 ms | 47.5 ms |

The keyword search (`searchUnits`, including the check of every session) is 60 to 85 times faster. The whole message is about 4 times faster, because the rest of the message still reads the whole history.

A message on a live session (the newest session growing turn by turn): 4.97 s before, 1.08 s after, at 11.2M.

Garbage collection while those messages ran: 17 to 23% of the time before, 11 to 14% after (from both runs; the first run's smallest size read 0, which looks like missed GC entries). In a CPU profile at 11.2M it went from 22% to 15% of samples.

### Where a message's time goes now

Each piece timed on its own at 11.2M (the same calls `buildPacket` makes), next to a CPU profile of 18 messages:

| Piece | Before | After |
| --- | ---: | ---: |
| Whole message | 5,496 ms | 979 ms |
| About-you lines (`pickAbout`: every user sentence split again and looked up) | 619 ms | 498 ms |
| Turn view (`turnView`: registers over the whole history, the ledger, the current session) | 382 ms | 275 ms |
| Keyword search (`searchUnits`) | 3,975 ms | 48 ms |
| Cosine of the message against every user turn (`embedRecall`) | 26 ms | 29 ms |
| Embedding the message | 0.4 ms | 0.4 ms |
| Splitting the message into words | 0.1 ms | 0.2 ms |

The profile after the change, by self time: garbage collection 15%, `notesFromTurn` (notes.ts, reading notes out of every turn) 8%, `contentWords` 8% (now called by notes, registers, the about-you lines and the counting index, not the unit index), `readCached` in about.ts 7%, the registers' sentence splitting and lookups about 15% across their functions, `Bm25.add` 3% (the counting and about-you indexes, still built per message). Cosine over every user turn is not the top cost: about 30 ms at 11.2M.

So the next bottleneck is the about-you lines, the notes and the registers, all of which re-read every turn on every message. Caching their per-turn results by turn text, the way the embeddings and now the units are, is the same kind of change.

### Opening the app (cold start)

Reading the history back is fast: parsing it from JSON takes 6, 14, 41 and 83 ms at the four sizes. The cost is in what's built from it.

| History | Before: first message | After: first message, nothing saved | After: index from nothing, embeddings warm | After: load the saved index | After: first message on the loaded index |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4M tokens | 1.36 s | 1.51 s | 0.63 s | 53 ms | 150 ms |
| 2.8M | 2.79 s | 2.87 s | 1.25 s | 94 ms | 276 ms |
| 5.6M | 6.15 s | 6.15 s | 2.95 s | 126 ms | 589 ms |
| 11.2M | 11.37 s | 12.41 s | 5.92 s | 196 ms | 1.35 s |

- **(a) Before**, the first message built the index (as every message did) and embedded every user turn.
- **(b) Building the kept index from nothing** takes a bit longer than the old throwaway build (5.1 s against about 4.0 s at 11.2M, index alone), because it also keeps each session's units and writes typed arrays. A chat pays it once, not every message.
- **(c) Loading the saved index** takes 0.2 s at 11.2M, and the first search after it checks every session by hash, about 0.1 s more than a warm message.
- **What's left on a cold open:** the first message embeds every user turn again, since the embedder caches by text in memory only. That's about 6 s at 11.2M (first message minus a later one) and it's now the biggest cold-start cost. Saving the embeddings next to the log the same way is the fix.

### Growing and deleting

Timed on the index alone at each size:

| History | Add a turn to the live session | Add a session (0.5K to 2.8K tokens) | Delete an exchange from a session | Delete a session | Rebuild everything instead |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4M tokens | 1.9 ms | 2.4 ms | 6.7 ms | 1.1 ms | 0.67 s |
| 2.8M | 2.7 ms | 4.3 ms | 4.7 ms | 8.9 ms | 1.54 s |
| 5.6M | 12.8 ms | 6.2 ms | 8.8 ms | 13.0 ms | 2.34 s |
| 11.2M | 16.8 ms | 13.3 ms | 17.8 ms | 8.7 ms | 5.14 s |

Most of each of these is the per-search check of every session (one comparison per turn, plus the rank table), not the indexing itself. Delete timings are from the second run.

## Size and memory

| History | History (JSON) | gzip | Saved index | gzip | Index in memory, built | Index in memory, loaded | Save (serialize) the first time, then after a turn | The log's own save (structured clone) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4M tokens | 5.2 MB | 1.5 MB | 6.0 MB | 1.7 MB | 21 MB | 9 MB | 90 ms, 46 ms | 5 ms |
| 2.8M | 10.2 MB | 3.0 MB | 11.6 MB | 3.4 MB | 32 MB | 13 MB | 226 ms, 75 ms | 27 ms |
| 5.6M | 20.6 MB | 6.1 MB | 22.8 MB | 6.7 MB | 53 MB | 20 MB | 235 ms, 103 ms | 55 ms |
| 11.2M | 41.0 MB | 12.2 MB | 44.8 MB | 13.2 MB | 85 MB | 29 MB | 373 ms, 323 ms | 157 ms |

- **The saved index is about as big as the history**: 4.0 MB per million tokens raw, 1.2 MB gzipped. Projected: about 40 MB (12 MB gzipped) at 10M tokens and 200 MB (60 MB gzipped) at 50M.
- **In memory** a built index takes more than a loaded one (spare room in arrays that grow by doubling, one map entry per word, and each session's cut units kept for rendering hits). Projected at 50M tokens: about 380 MB built, 130 MB loaded, against the phone's 1.9 GB for the whole app. The history itself and the embedding cache (1 KB per user turn) come on top.
- **Process memory** at 11.2M, measured after the benchmark's messages: heap 566 MB after against 520 MB before (both include about 309 MB for the benchmark's copy of the whole LongMemEval_S file); RSS 1.5 GB after against 3.6 GB before, since the old path left the garbage of a full rebuild on every message.
- **Saving after a turn** costs about 0.3 s of main-thread work at 11.2M, twice the log's own save. It runs after the reply is shown, but it grows with the history. If it shows on a phone, save less often (when the page is hidden, or every few minutes): the index is derived, so a missed save only means re-indexing the sessions that changed.
- **Common words.** Stopwords are dropped before indexing (`text.ts`), but numbers and words like "help", "make" and "use" aren't. The most common word ("1") is in about 22,000 of 46,000 units at 13M tokens; its list is 22,000 pairs (176 KB). Nothing blows up: across all words there are about 3.1M pairs in the main index at 13M tokens, and a search scans only the lists of the message's words.

## Projection

What a message costs, from the fitted slopes (about 0.46 s per million tokens before, 0.11 s after, on this machine). Rates are guesses, user messages and replies together. Past 11.2M tokens this extrapolates in a straight line; nothing past that was measured.

| Rate | | 1 month | 6 months | 1 year | 3 years |
| --- | --- | ---: | ---: | ---: | ---: |
| Light, 10K tokens a day | history | 0.3M | 1.8M | 3.7M | 11M |
| | before → after | 0.14 → 0.03 s | 0.8 → 0.2 s | 1.7 → 0.4 s | 5.0 → 1.2 s |
| Heavy, 30K a day | history | 0.9M | 5.5M | 11M | 33M |
| | before → after | 0.4 → 0.1 s | 2.5 → 0.6 s | 5.0 → 1.2 s | 15 → 3.6 s |
| Coding all day, 100K a day | history | 3M | 18M | 37M | 110M |
| | before → after | 1.4 → 0.3 s | 8 → 2 s | 17 → 4 s | 50 → 12 s |

The after column is now almost all the about-you lines, notes and registers. With those cached per turn, a message would follow the query instead of the history. Past about 30M tokens, memory on a phone becomes the limit before time does.

## Not measured

- **A phone.** All of this is 2 Xeon cores under Node. iPhone Safari is likely several times slower, and IndexedDB's read and write of a 45 MB value there isn't measured.
- **The web app end to end.** The web code (load at open, save in `saveChat`, refresh on delete) is wired and type-checks, but there's no browser test of it; the CLI has one.
- **LongMemEval_M.** The stacks are _S histories with some sessions repeated across questions.

## Reproduce

```
evals/scripts/fetch-longmemeval.sh && evals/scripts/fetch-embedders.sh
# one tier per process, for clean memory numbers
node --expose-gc --max-old-space-size=6000 --experimental-strip-types --no-warnings evals/loop/scale-bench.ts --stack 80
# equality: fresh, grown and loaded index on the dev slice; run on two builds and compare the digests
node --max-old-space-size=4000 --experimental-strip-types --no-warnings evals/loop/scale-bench.ts --check 50 --digest digest.json
node --max-old-space-size=4000 --experimental-strip-types --no-warnings evals/loop/empty-rate.ts --json > empty.json
```
