# Note-writer models

Research date: 2026-11-29. Goal: a small model that turns one past exchange (user message plus assistant reply, roughly 300-500 tokens in, 100-300 out) into clean, self-contained bullet notes with clear intent, keeping every fact, decision, preference, number, name and date, with pronouns and references resolved. The original exchange is always kept; the packet would read notes instead of raw text.

Two ways to run it:

- **Browser:** WebGPU or WASM, barely noticeable, small memory. Stock transformers.js, WebLLM or llama.cpp WASM count, and so does Beep's sister runtime Tilde (WebGPU, LFM family), which can take per-model engine tweaks for this exact job (see [Engine tweaks](#engine-tweaks-for-a-browser-note-writer-proposals)).
- **CI:** llama.cpp on a GitHub Actions runner (4 vCPU, 16 GB RAM, no GPU), once per new message, temperature 0.

Every repo id below was checked on the Hugging Face Hub on the research date. Sizes are file sizes from the Hub.

## Ranked shortlist

| # | Model (repo) | GGUF repo / file | Size | License | Why test it |
|---|---|---|---|---|---|
| 1 | [LiquidAI/LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) (Oct 2026) | `LiquidAI/LFM3-1.7B-GGUF` / `LFM3-1.7B-Q4_K_M.gguf` (1.10 GB) or `LFM3-1.7B-QAD-Q4_0.gguf` (1.05 GB); `LFM3-1.7B-Q8_0.gguf` (1.85 GB) | 1.73B | LFM Open License v1.0 | Best instruction following found at this size (IFEval 96.7, IFBench 73.0, IFStruct 93.7). Tilde already targets LFM3, so the browser route can share the loaded weights. Reasoning is on by default; it must be forced off. |
| 2 | [LiquidAI/LFM2-1.2B-Extract](https://huggingface.co/LiquidAI/LFM2-1.2B-Extract) (Sep 2025) | `LiquidAI/LFM2-1.2B-Extract-GGUF` / `LFM2-1.2B-Extract-Q4_K_M.gguf` (731 MB), `LFM2-1.2B-Extract-Q8_0.gguf` (1.25 GB) | 1.17B | LFM Open License v1.0 | Purpose-built: unstructured text to schema JSON, trained for greedy decoding at temperature 0, single turn, with a keyword-faithfulness metric. Closest ready-made fit for "no loss" structured notes. |
| 3 | [LiquidAI/LFM2.5-1.2B-Instruct](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct) (Jan 2026) | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` / `LFM2.5-1.2B-Instruct-Q4_K_M.gguf` (731 MB), `LFM2.5-1.2B-Instruct-Q8_0.gguf` (1.25 GB), `LFM2.5-1.2B-Instruct-QAD-Q4_0.gguf` | 1.17B | LFM Open License v1.0 | General instruct with no thinking mode, IFEval 86.2. Has official ONNX (WebGPU) and an `mlc-ai` WebLLM build. The plain-prose baseline against #2. |
| 4 | [LiquidAI/LFM2-350M-Extract](https://huggingface.co/LiquidAI/LFM2-350M-Extract) (Sep 2025) | `LiquidAI/LFM2-350M-Extract-GGUF` / `LFM2-350M-Extract-Q8_0.gguf` (379 MB), `LFM2-350M-Extract-Q4_K_M.gguf` (229 MB) | 355M | LFM Open License v1.0 | The truly tiny browser option. Liquid reports it beats Gemma 3 4B at extraction. Expect weaker coreference; test whether it drops facts. |
| 5 | [openbmb/MiniCPM5-2B](https://huggingface.co/openbmb/MiniCPM5-2B) (Sep 2026) | `openbmb/MiniCPM5-2B-GGUF` / `MiniCPM5-2B-Q4_K_M.gguf` (1.56 GB), `MiniCPM5-2B-Q8_0.gguf` (2.68 GB) | ~2B dense | Apache-2.0 | The Apache-licensed control. Plain Llama-style architecture, so any llama.cpp build runs it. IFEval 87.8 (from Liquid's LFM3 comparison table). CI route only; too big for a quiet browser job. |
| 6 | [chentong00/propositionizer-wiki-flan-t5-large](https://huggingface.co/chentong00/propositionizer-wiki-flan-t5-large) (2023) | Community only: `alan314159/propositionizer-wiki-flan-t5-large-Q8_0-GGUF` / `propositionizer-wiki-flan-t5-large-q8_0.gguf` (834 MB). ONNX: `Xenova/propositionizer-wiki-flan-t5-large` | 783M | Apache-2.0 | The original Dense X proposition model. Trained on Wikipedia, not chat, so it is a baseline to beat, not a likely winner. |

Suggested order of testing: #2 and #3 first (cheap, same architecture, same runtime path), then #1, then #4 for the browser floor. #5 answers "is the LFM license a problem worth paying for". #6 only if time allows.

## Purpose-built models

**Liquid Nanos (task fine-tunes of LFM2, Aug-Sep 2025).** Announced in [Liquid's Nanos post](https://www.liquid.ai/blog/introducing-liquid-nanos-frontier-grade-performance-on-everyday-devices).

- `LiquidAI/LFM2-350M-Extract` and `LiquidAI/LFM2-1.2B-Extract`. Extracts from articles, transcripts and reports into JSON, XML or YAML following a schema in the system prompt (defaults to JSON). Card: "strongly recommend greedy decoding with temperature=0", "intended for single-turn conversations". Evaluated on 5,000 synthetic documents with syntax score, format accuracy, keyword faithfulness (are output values present in the input) and two LLM-judge scores; results are charts only. Claims: 350M beats Gemma 3 4B; 1.2B beats Gemma 3 27B. Context 32K. Browser: `onnx-community/LFM2-350M-Extract-ONNX`, `onnx-community/LFM2-1.2B-Extract-ONNX`. Fit: high, as long as the schema asks for decontextualized sentences (for example `{"notes":[{"kind":"fact|decision|preference|todo","text":"..."}]}`). It is trained to extract, not to rewrite, so pronoun resolution must be tested.
- `LiquidAI/LFM2-1.2B-RAG` (GGUF: `LiquidAI/LFM2-1.2B-RAG-GGUF`, `LFM2-1.2B-RAG-Q4_K_M.gguf`). Answers from supplied documents. Not a note writer; useful later as a grounded reader of notes.
- `LiquidAI/LFM2.5-VL-450M-Extract` and `-1.6B-Extract` (May 2026) are vision extractors; not relevant.

**Propositionizers (Dense X Retrieval).**

- `chentong00/propositionizer-wiki-flan-t5-large`, Apache-2.0, 783M, input format `Title: ... Section: ... Content: ...`, output a JSON list of propositions. Trained by distilling GPT-4 propositions of Wikipedia passages. Browser via `Xenova/propositionizer-wiki-flan-t5-large` (transformers.js).
- `liliplanet/propositionizer-mt5-small` (Apr 2026), 300M mT5, int8 ONNX for transformers.js, distilled from Claude Haiku 4.5 on news and Wikipedia in EN/KO/JA/ZH. Tiny, but news-domain and needs `repetition_penalty=2.0`.
- `agentlans/Qwen3-0.6B-proposition-extractor` (Nov 2025), Apache-2.0, HTML-in/HTML-out, Wikipedia propositions. Card says it needs warm sampling (temperature 0.6) or it just copies sentences, which conflicts with temperature 0.

**Memory-extraction fine-tunes.** Nothing official from Mem0, Letta (MemGPT) or Zep at small size; they prompt general LLMs. Community attempts found:

- `aryaniyaps/mem-extractor` (Apache-2.0, 4B Qwen3-4B-Instruct-2507 QLoRA, Q8_0 GGUF 4.28 GB). Its own card reports extraction got worse after fine-tuning (reference coverage 90.9% to 74.5%) and documents wrong dates. Too big and a warning sign for naive fine-tuning.
- `cosmos98a/mem0_llama31_8b_finetuned_gguf` (8B, May 2025). Too big, no evals.
- AtomMem ([arXiv 2606.19847](https://arxiv.org/html/2606.19847v1)) fine-tunes Qwen3-14B as a "Fact Executor" for self-contained atomic facts; weights not released.

**Claim, decontextualization and atomic-fact models.** All found are either old and large (`gaotianyu1350/decontextualizer-t5-3b`, `nfliu/decontextualizer-llama-7b`) or narrow-domain community fine-tunes (climate claims on LFM2-350M, stance claims on Qwen3 0.6B/1.7B). None fit better than prompting #1-#3. No FActScore-style decomposer at under 2B with evals was found.

**Takeaway:** the Liquid Extract nanos are the only maintained, small, temperature-0 extraction models. Everything else is either a 2023 Wikipedia propositionizer or an unevaluated community fine-tune. A custom fine-tune of #2 or #3 on teacher-written notes is the likely end state; the Extract cards link Liquid's SFT notebooks.

## New general small models (mid 2025 to Nov 2026)

| Model | Released | Params | License | IFEval (as reported) | GGUF | Browser | Context |
|---|---|---|---|---|---|---|---|
| [LiquidAI/LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) | 2026-10-27 | 1.73B | LFM Open v1.0 | 96.66 (IFBench 73.03) | `LiquidAI/LFM3-1.7B-GGUF` (needs llama.cpp b11960 / v0.8.0+) | `LiquidAI/LFM3-1.7B-ONNX`, `model_q4f16` (1.38 GB) on onnxruntime-web/webgpu; not tagged transformers.js | 256K |
| [LiquidAI/LFM2.5-2.6B](https://huggingface.co/LiquidAI/LFM2.5-2.6B) | 2026-07-28 | 2.6B | LFM Open v1.0 | 95.39 | `LiquidAI/LFM2.5-2.6B-GGUF` | `LiquidAI/LFM2.5-2.6B-ONNX` | - |
| [LiquidAI/LFM2.5-1.2B-Instruct](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct) | 2026-01-06 | 1.17B | LFM Open v1.0 | 86.23 (IFBench 47.33) | `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` | `LiquidAI/LFM2.5-1.2B-Instruct-ONNX`, `mlc-ai/LFM2.5-1.2B-Instruct-q4f16_1-MLC` | 32K |
| [LiquidAI/LFM2.5-230M](https://huggingface.co/LiquidAI/LFM2.5-230M) | 2026-06-24 | 230M | LFM Open v1.0 | 71.71 (IFBench 38.40) | `LiquidAI/LFM2.5-230M-GGUF` / `LFM2.5-230M-Q8_0.gguf` (247 MB) | `LiquidAI/LFM2.5-230M-ONNX` | 32K |
| [openbmb/MiniCPM5-2B](https://huggingface.co/openbmb/MiniCPM5-2B) | 2026-09-06 | ~2B | Apache-2.0 | 87.83 (Liquid's table) | `openbmb/MiniCPM5-2B-GGUF` | community WebGPU only | - |
| [openbmb/MiniCPM5-1B](https://huggingface.co/openbmb/MiniCPM5-1B) | 2026 (before the 2B) | 1.08B | Apache-2.0 | not reported | `openbmb/MiniCPM5-1B-GGUF` / `MiniCPM5-1B-Q4_K_M.gguf` (688 MB), `-Q8_0` (1.15 GB) | community Space only | 128K |
| [Qwen/Qwen3.5-2B](https://huggingface.co/Qwen/Qwen3.5-2B) | 2026-02/03 | 2B (VLM) | Apache-2.0 | 61.2 non-thinking, 78.6 thinking | `unsloth/Qwen3.5-2B-GGUF` / `Qwen3.5-2B-Q4_K_M.gguf` (1.28 GB) | `onnx-community/Qwen3.5-2B-ONNX` | 262K |
| [Qwen/Qwen3.5-0.8B](https://huggingface.co/Qwen/Qwen3.5-0.8B) | 2026-02/03 | 0.8B (VLM) | Apache-2.0 | 52.1 non-thinking | `unsloth/Qwen3.5-0.8B-GGUF` / `Qwen3.5-0.8B-Q4_K_M.gguf` (533 MB), `-Q8_0` (812 MB) | `onnx-community/Qwen3.5-0.8B-Text-ONNX` | 262K |
| [google/gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it) | mid 2026 | E2B (larger on disk) | Gemma terms | not checked | `google/gemma-4-E2B-it-qat-q4_0-gguf` / `gemma-4-E2B_q4_0-it.gguf` (3.35 GB) | `onnx-community/gemma-4-E2B-it-ONNX` | - |
| [ibm-granite/granite-4.0-h-1b](https://huggingface.co/ibm-granite/granite-4.0-h-1b), `granite-4.0-350m` | 2025-10-07 | 1.5B / 350M | Apache-2.0 | not checked | `ibm-granite/granite-4.0-h-1b-GGUF` / `granite-4.0-h-1b-Q4_K_M.gguf` (901 MB) | `onnx-community/granite-4.0-1b-ONNX-web`, `granite-4.0-350m-ONNX-web` | 128K |
| [google/gemma-3-270m-it](https://huggingface.co/google/gemma-3-270m-it) | 2025-08-14 | 270M | Gemma terms (gated) | not checked | community | community | 32K |

Notes:

- **LFM3-1.7B** is the strongest instruction follower at this size by a wide margin, and Liquid positions it for "structured outputs and domain-specific fine-tuning". Two cautions: thinking is on by default and the card says `enable_thinking=False` "can be inconsistent", so the note writer should prefill an empty `<think></think>` block or stop on its close tag; and the card's recommended sampling is temperature 0.1 with repetition penalty 1.1, so temperature 0 needs a check for loops. Liquid reports about 1 GB at 4-bit and 1.8-2.8x faster decode than the next-fastest model it tested (llama.cpp, Q4_0), but no absolute CPU tokens/s.
- **LFM2.5-1.2B-Instruct** reports 335 tok/s prefill and 70 tok/s decode at Q4_0 on a Galaxy S25 Ultra CPU (719 MB), and "239 tok/s decode on AMD CPU" without details.
- **LFM2.5-230M** reports 213 tok/s decode on a Galaxy S25 Ultra and 42 tok/s on a Raspberry Pi 5, and recommends it for data extraction. A plausible base for a fine-tuned browser note writer; untuned, its IFBench of 38 is too low to trust for "no loss".
- **Qwen3.5 small** models are multimodal and weak at instruction following in non-thinking mode. Qwen3.6 has no small sizes (27B and 35B-A3B only); no Qwen4 exists on the Hub.
- **Gemma 4 E2B** is about 3.35 GB at Q4_0 because of per-layer embeddings, too heavy for a quiet background job.
- **SmolLM3** is 3B only (`HuggingFaceTB/SmolLM3-3B`, Jul 2025). **Phi**: nothing new under 2B.
- **License:** the LFM Open License v1.0 allows free commercial use below USD 10M annual revenue (its "Threshold"). Apache-2.0 alternatives are MiniCPM5, Qwen3.5 and Granite 4.

**CPU estimate for CI (not measured anywhere I found; measure before deciding).** A 1.2B model at Q4 with llama.cpp on 4 vCPUs should prefill on the order of 100-300 tok/s and decode on the order of 20-40 tok/s, so one exchange (about 500 in, 250 out) would take roughly 5-15 seconds. LFM3-1.7B is about 1.5x the work, plus any thinking tokens that leak. Model download (0.7-1.9 GB) should be cached with `actions/cache`. Memory is not a constraint at 16 GB.

## Prior art: do notes lose recall?

The consistent finding from 2024-2026: **notes or facts as an added retrieval key help; notes replacing the raw text hurt.** Beep's plan already keeps originals. The risk is the second half of the plan, where the packet reads notes instead of raw text.

- **Dense X Retrieval** (Chen et al., EMNLP 2024, [arXiv 2312.06648](https://arxiv.org/abs/2312.06648)). Proposition-level indexing beats passages: Recall@20 +10.1 for unsupervised retrievers, +2.7 for supervised; downstream QA EM about +3 at a 500-token budget. Wikipedia, not chat.
- **LongMemEval** (Wu et al., ICLR 2025, [arXiv 2410.10813](https://arxiv.org/abs/2410.10813)). Key = raw round + extracted facts raised Recall@10 from 0.692 to 0.784 and QA 4-6 points; average +9.4% recall, +5.4% accuracy. Facts alone as keys lowered Recall@5 (0.582 to 0.530). Summaries or facts as the *value* "negatively impact QA performance due to information loss", except multi-session reasoning.
- **SeCom** (Pan et al., ICLR 2025, [arXiv 2502.05589](https://arxiv.org/abs/2502.05589)). Topic segments beat turns, sessions and summaries on LoCoMo (GPT4Score 71.57 vs 65.58 turn, 53.87 summary). LLMLingua-2 compression as denoising was worth up to 9.46 points. Summaries "lost crucial details".
- **Mem0** ([arXiv 2504.19413](https://arxiv.org/abs/2504.19413)). Extracted-fact memory trades a few points of LoCoMo accuracy against full context for large token and latency savings.
- **Fidelity Before Structure: Verbatim Chunks Beat Lossy Artifact Extraction** (An, 2026, [arXiv 2601.00821](https://arxiv.org/abs/2601.00821)). Same pipeline, only the stored unit changes: verbatim chunks 43.9% vs extracted artifacts 28.0% on LoCoMo, 67.4% vs 45.4% on LongMemEval-S. Storing artifacts *alongside* chunks was statistically the same as chunks alone (42.5%, 64.6%). Accuracy fell steadily as fewer source tokens were kept. Artifacts were better at abstaining.
- **Diagnosing Retrieval vs. Utilization Bottlenecks** ([arXiv 2603.02473](https://arxiv.org/abs/2603.02473)). On LoCoMo with GPT-5-mini: raw chunks 77.9-81.1%, Mem0-style facts 72.2-77.3%, MemGPT-style summaries 70.1-73.3% (summaries won only under BM25). The retrieval method mattered more (about 20 points) than the write strategy (3-8 points).
- **Reproducing LightMem** (Zhou et al., [arXiv 2607.29104](https://arxiv.org/abs/2607.29104)). On LongMemEval-S, raw-turn RAG generally beat LightMem at matched depth (-2.4 to -4.8). LightMem won only at tight budgets (+5.5 at about 330 tokens per question, -1.0 at about 935). Oracle gold raw turns reached 89.0% vs 77.7% for gold LightMem entries, an upper-bound loss of about 11 points from construction.
- **Rethinking How to Remember / TriMem** ([arXiv 2605.19952](https://arxiv.org/abs/2605.19952)). Extracted facts cover about 14.5% fewer answer tokens than the dialogue. Removing raw dialogue from their three-tier store cost 5.2 F1 (54.26 to 49.02).
- **AtomMem** ([arXiv 2606.19847](https://arxiv.org/abs/2606.19847)). The counterpoint: flat atomic facts beat raw LoCoMo dialogue (multi-hop F1 20.97 to 37.03), with a 14B extractor. Information loss not measured.

**What this means for Beep:**

1. Use notes as an extra retrieval key (embed or index note + raw together). This is the one change with consistent gains.
2. If the packet shows notes instead of raw text, gate it: show the note only when a cheap check says nothing was lost, otherwise show the raw exchange. A model-free check: every number, date, URL, code token, quoted string and capitalized name in the exchange must appear in the notes.
3. Measure the swap on Beep's own memory evals (raw vs notes vs raw + notes) before committing; the gains for notes in the literature come mainly from tight token budgets.

## Engine tweaks for a browser note writer (proposals)

For Tilde or any custom WebGPU runtime, given 300-500 tokens in and 100-300 out per exchange, run in the background:

1. **Fixed small cache.** Preallocate attention KV for about 1K tokens and the fixed conv state once; no growth or paging. LFM's conv layers already carry constant-size state.
2. **Cached system prompt.** Prefill the note-writing instructions and schema once, snapshot the cache, and restore it per exchange so only the exchange itself is prefilled.
3. **Prefill tuned for M of about 300-500.** One prefill chunk per exchange; pick GEMM tiles for that shape instead of long-context chunking (Liquid's ONNX guidance is chunks of at most 256 on WebGPU, so test 256 against 512).
4. **Batch the backlog.** Decode is memory-bound, so writing notes for 4-8 exchanges as one batch costs little more than one. Useful when backfilling old history.
5. **Prompt-lookup (copy) speculative decoding.** Notes mostly reuse spans of the input, so draft n-grams from the exchange and verify them in one step. Likely the biggest decode win for this task.
6. **Greedy on GPU.** Argmax on the device and read back only token ids; no sampling path is needed at temperature 0.
7. **Grammar-constrained output.** A tiny JSON or bullet grammar stops format drift and lets the engine stop exactly at the end, with no trailing tokens.
8. **Thinking off by construction** for LFM3: prefill an empty think block instead of relying on `enable_thinking=False`.
9. **Quantization.** q4 weights with int8 or fp16 embedding and LM head (as in `LFM3-1.7B-ONNX` `model_q4f16`); use the QAD Q4_0 checkpoints where Liquid ships them. Avoid 2-3 bit quants: names and numbers are what break first.
10. **Share weights with the chat model.** If the chat model is already LFM3-1.7B, run the note writer on the same loaded weights (prompt only, or a LoRA adapter), so memory cost is only the cache.
11. **Idle scheduling.** Run only when the tab is idle, yield between decode steps, and drop the weights after the backlog is empty if no chat model is loaded.
