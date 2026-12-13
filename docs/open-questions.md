# Open questions

Each has a current lean. None is settled until it moves to [decisions.md](decisions.md).

## History storage and encryption

Storage is either/or: GitHub sync (built in the web app) for people who want history in a repo they own, and a hosted service with accounts for everyone else. Leading option: its own backend on Cloudflare (Workers plus D1), where deleting history is a row delete rather than a git history rewrite. Lookups hit a local copy either way, so the backend is about sync, accounts and deletes, not speed.

Where encryption happens is the real choice:

| | Encrypt on the device | Encrypt on the server |
| --- | --- | --- |
| Who can read history | Only you | The service, under its keys |
| Where the packet is built | On the device (the server only sees ciphertext) | On the server, close to the model call |
| Lost password | Lost history | Recoverable |
| Server-side features (background sorting, welcome-back) | Harder: needs the device online, or a key you hand over | Straightforward |

Lean: on the device. Pending a pick. Background in [research/history-storage.md](research/history-storage.md).

## Topic window vs fully fresh packet

The last few turns always ride along raw, with the count set per model profile (it can be zero). The web app now widens that window back over earlier turns that share words with it, up to 2K tokens (`topicTokens`). Still open: whether that beats the fixed window. LongMemEval can't say, since its question always comes in a fresh session, so it waits on the pain-mined set.

## Sticky packets

Could the packet itself be mostly cacheable? Items retrieved on earlier turns keep their place, in time order, across turns. New items are appended at the end, and items drop only when the topic changes. Then most of the packet is an unchanged prefix, which saves cost on Claude and prefill time on local models. The tradeoffs: stale items ride along longer, and the budget fills faster. Not decided; worth testing once the basic packet works.

## Packet recipes by prompt type

Every message gets the same packet shape today: one search over the message, plus registers, notes and code when they match. Should the packet be shaped by what the prompt needs fetched? The proposal is four small axes instead of one flat list of prompt types: where the answer lives (the user's words, an earlier reply, code, the web, nowhere), its shape (one fact, a list, a stretch of time, a block of code), what it points back at (the last reply, an offer, a named turn) and intent (recall, redo, continue, new). Each combination picks a recipe, trained on outcome labels: whichever recipe answered correctly with the fewest tokens. Those labels need a reader run per recipe per question, so they're paid. Lean: try it after ask splitting ([#115](https://github.com/KealJones/beep/issues/115)), with today's generic packet as the fallback whenever the axes are unsure. Issue: [#123](https://github.com/KealJones/beep/issues/123).

## One save-time pass or many

Each index splits and stems a saved message on its own: the all-words and user-words BM25 in `packet.ts`, tally's in `tally.ts`, the about-you index in `about.ts`. One shared word stream per saved message (tokens, stems, role, turn ID) could feed every index instead. Separate passes keep each index independent, so it can be tuned or dropped alone. Lean: race both on stacked histories (scale-bench, [#99](https://github.com/KealJones/beep/pull/99)) before choosing. Related: [#107](https://github.com/KealJones/beep/issues/107).

## Entity mentions

A question like "how big is my family" needs every mention of those people, and search only matches words, so a name, "my wife" and "the kids" in different chats don't come together. Proposal: tag names and relation phrases at save time with a small deterministic NLP library, keyed by turn ID. wink-nlp is the candidate: TypeScript, MIT, reports 650K tokens/s, with an English lite model of about 1 MB. Its built-in entities are numbers, dates, emails, URLs and the like, not people, so names would come from its proper-noun tags plus custom patterns for relation phrases. The caution: MGMem's mention graph scored below plain BM25 on LongMemEval_S (72.6% vs 74.6%; [arXiv 2611.33174](https://arxiv.org/abs/2611.33174)), and person cards (P24) weren't kept because LongMemEval has too few person questions. Lean: measure it first, on a set with real person questions. Issue: [#121](https://github.com/KealJones/beep/issues/121).

## One-time backfill with ID-keyed derived data

Derived data is either rebuilt from the whole history (the BM25 indexes, every message) or only built going forward (topics). Proposal: on first open, process every past turn once, save the result next to the log keyed by turn ID, keep it current one turn at a time, and have a delete subtract exactly that turn's contributions. The offers ledger already works this way, with `rebuildLedger` and a test holding the two equal. The catch: units are cut per session, so a delete or an out-of-order pull re-cuts that session's units, and its derived data has to be redone for the whole session. Lean: build it with a rebuild path and an equality test for every derived store, as the ledger does. Issue: [#122](https://github.com/KealJones/beep/issues/122).

## Voice in v1

Read-aloud and dictation, with live status (heard, thinking, working). Lean: no, add it later.

## Eval data

Request a real chat export so the evals run on real history.

## Scoring spec

What counts as a pass for each canary and test. Written by a person, not by the model that builds the packet.

## Model keys and providers

The app takes a pasted Claude key, or runs LFM3 on the device with none. Still open: a hosted keyless demo, and whether to bring other providers back once they're tested. See [research/model-providers.md](research/model-providers.md).

## Tagline

Still needed.
