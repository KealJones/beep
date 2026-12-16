# Changelog

Benchmarks are pinned to the version they measured. The BEAM-500K head-to-head ([results](evals/results/beam-500K.md)) measured 0.1.0; nothing after it is covered by those numbers.

## Unreleased

- **Look-back:** reads each reply as it comes in, not only once the chat goes quiet, so a preference or standing rule you just said is in the next packet. The quiet-chat pass still runs afterward, catches what the live pass missed and writes the timeline. The evals replay the same live pass reply by reply on chats that have times (benchmark chats have none, so BEAM is unchanged).

## 0.2.0 (December 8, 2026)

The launch. Changes since the benchmark, the ones that change what the model sees first:

- **Packet:** saved notes come in by meaning even when the chat search finds nothing ("tell me about my dog" now finds "dog: Biscuit, a corgi"), and the meaning floor drops from 0.25 to 0.2.
- **System prompt:** the model is told it's Beep, that each message starts fresh with its last reply and a packet, and that its own earlier turns may show only in part, so it shouldn't take back an answer unless a full result shows it was wrong.
- **Topics:** a hidden topic line the model writes without its tags is still hidden.

Web app:

- A three-step first-run setup: Claude key (with a spending cap) or LFM3 on the device, GitHub or this browser only, then a few choices.
- A demo with no key: a made-up month of chats about a pottery shop, answered by Claude Haiku 5.5, capped at 10 messages.
- Delete one message from its menu; every delete also clears that turn's files and the offers it made.
- Quoted turn IDs in a packet link back to the message they came from.
- Images a reply draws show inline (`data:` images only).
- Only Claude and LFM3 are offered; the offer chips under replies are gone.
- The look of the write-ups: pulp paper, signal red, Jost.

Command line:

- `beep chat` runs on a Claude plan through `claude -p` when there's no API key.

Data: every BEAM-500K answer and judge verdict is published in [evals/results/beam-500K-raw](evals/results/beam-500K-raw).

## 0.1.0 (December 5, 2026)

The version the BEAM-500K head-to-head ran on: 82.3% at about $0.16 per correct answer, against 81.0% to 81.9% at $0.63 to $0.65 for Claude Code's search and memory setups. Tagged at commit `b8a7981`.
