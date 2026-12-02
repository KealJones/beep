# LoCoMo conv-26: Beep vs full context vs Pi (Claude Opus 5.5)

The setup the MemoryTax paper (arXiv 2610.29823) ran: LoCoMo conv-26, 419 turns over 19 sessions, and its 152 non-adversarial questions. Every method reads the same conversation, photo captions included. Each harness keeps its own shipped behavior:
- Beep runs the claude profile as it ships.
- Full context is the whole conversation with no search, as the paper ran it.
- Pi 1.1.0 runs at thinking high with the paper's own prompt.

Every answer is graded by Claude Opus 5.5 with Mem0's lenient rubric, reconstructed from the paper's description. The paper graded with GPT-4o-mini. Costs are list prices from the calls' own token counts. Beep's runs used no prompt caching; Pi's caching is counted as Pi reported it.

| Method | Accuracy, all 152 | Accuracy, the 132 Pi answered | Cost / question | Cost / correct answer | Input tokens / question | Tool calls / question | Latency / question |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Beep packet | 97.4% (148) | 99.2% (131) | $0.045 | $0.047 | 9,643 | 0.31 | 3.9 s |
| Beep packet, no tools | 83.6% (127) | 84.8% (112) | $0.026 | $0.031 | 4,725 | 0 | 3.8 s |
| Full context | 98.0% (149) | 99.2% (131) | $0.112 | $0.114 | 26,109 | 0 | 4.2 s |
| Pi 1.1.0 | (stopped at the $15 cap) | 99.2% (131) | $0.117 | $0.118 | 45,362 (24,547 cached) | 2.0 (3 model calls) | 8.2 s |

Runs: Beep [46810154736](https://github.com/KealJones/beep/actions/runs/46810154736), full context [46811624008](https://github.com/KealJones/beep/actions/runs/46811624008), Pi [46812390997](https://github.com/KealJones/beep/actions/runs/46812390997). One run each.

Notes:
- **Pi's cost.** Pi read the whole conversation file most of the time, so it used far more tokens than the paper reports: 45K input per question here, against about 10K there, and $0.117 per question against $0.046. It ran on the same prompt, version and model. The paper doesn't say how its Pi kept input that low.
- **Beep's tokens.** Most of Beep's 9.6K input tokens per call are the system prompt and tool definitions; the packet itself averages 3.3K. Caching that fixed prefix, which the app's provider supports, would cut most of the input cost. This table doesn't model caching.
- **Pi's missing 20.** Pi stopped starting new questions at the $15 cap, after 132. That's why the middle column compares everyone on the same 132.
