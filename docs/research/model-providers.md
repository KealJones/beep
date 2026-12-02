# Model providers and keys

Notes from mid-November 2026. Nothing here is verified against official pages yet (see the last section).

## Runtime roles

- **Front model:** a strong conversational model with general tools. The one you talk to.
- **Picker:** the same provider's cheap model (Haiku, Flash and the like) that grabs missing context each turn, racing the front model. A small local model as picker is a later experiment, probably too slow for now.

## Paths

- **Bring your own key** is always an option. Claude and ChatGPT are the main path. For Claude that means a Console API key or OpenRouter; there is no "sign in with Claude" for third-party apps.
- **OpenRouter** offers one-click sign-in with no pasted key. Filter out routes that train on your data.
- **Free paths,** for people without a key:
  - Groq: a candidate default free path (gpt-oss-120b as front, gpt-oss-20b as picker).
  - Cloudflare Workers AI.
  - Gemini, behind a privacy warning, since free tiers often train on what you send.
- The provider list lives in config, with a fallback chain.
- **Out:** GitHub Models, retired on 2026-07-30.

## In the browser: LFM3 through Tilde

Checked 2026-11-30 against LFM3's model card and `chat_template.jinja` (LiquidAI/LFM3-1.7B on Hugging Face) and Tilde v0.2.0's source (commit `7e9a79e`).

- **LFM3 does tool calling natively.** Liquid trained it for "local agents, tool calling, structured outputs" and reports BFCL V4 71.4 and ToolSandbox 80.4 for the 1.7B. Tools go in the system prompt as one JSON object per line inside `<tools>…</tools>` (Python's `json.dumps` spacing). Calls come out as XML, not JSON: `<tool_call>\n<function=NAME>\n<parameter=KEY>\nVALUE\n</parameter>\n</function>\n</tool_call>`, several separated by a blank line, values as plain text (non-strings as JSON). Results go back as a `tool` turn wrapped in `<tool_response>…</tool_response>`. It also supports deferred tools (`defer_loading`, found through a search tool), which Beep doesn't use.
- **Thinking:** on by default (`<think>` opens the reply); `<think></think>` turns it off, which the card says "can be inconsistent". Answers before the last user message keep only an empty `<think></think>`. Beep turns it off: at ~12 tokens a second on an iPhone, thinking would double the wait.
- **Sampling:** temperature 0.1, top-k 50, repetition penalty 1.1 for chat and tool use. Tilde reads the same defaults from the GGUF.
- **Tilde does no chat template for tools.** Its `formatChat` covers system, user and assistant only ("tools are left to the caller"), so core's `local.ts` renders the whole prompt and calls Tilde's `generate(prompt)`. Tilde matches special tokens like `<|im_start|>` in the text and gives them back as text in replies, so tool calls can be parsed from the reply. That also means any text in the prompt holding a special-token string becomes the token: LFM3's tokenizer has 140 added tokens, every `<|…|>` plus `<think>`, `<tools>`, `<tool_call>`, `<function=`, `<parameter=`, `<tool_response>` and their closing tags. Beep breaks them up in message and tool text.
- **What Tilde runs:** LFM3 1.7B from `LFM3-1.7B-QAD-Q4_0.gguf` (1,049,615,680 bytes). LFM3 has no other text size, and Tilde's LFM3 matmuls take Q4_0 only, so the Q4_K_M, Q6_K and Q8_0 files don't load. It also runs LFM3 Omni 2B and Qwen3 0.6B (Qwen3 has its own tool format; not wired in). About 1.1 GB on the GPU at a 4K context, ~12 tok/s writing and ~150 tok/s reading on an iPhone 16. WebGPU only, no CPU fallback; measured on iPhones in Safari 27 and checked in headless Chrome.
- **Packaging:** Tilde isn't on npm. Its README says to import it from jsDelivr or GitHub Pages, as plain ES modules with no build step. Beep imports it from jsDelivr pinned to v0.2.0's commit (a tag can move), like the voice.

## Key safety

- The key never goes in synced history.
- Only one module can touch it.
- No third-party scripts, plus a strict Content Security Policy.
- Recommend a dedicated key with a spend cap.

## Later ideas

- Beep as a Claude.ai connector (v2).

## To verify before building on any of this

- OpenRouter's sign-in flow.
- Groq and Gemini free-tier terms, including training on inputs.
- ~~Which providers allow calls straight from a browser.~~ Checked 2026-11-30 with a CORS preflight to each chat-completions URL: Groq, Gemini's OpenAI-compatible endpoint, OpenRouter and Cerebras allow it; Cloudflare's API (`api.cloudflare.com`) doesn't, so Workers AI needs a relay.
- Anthropic's terms on third-party app sign-in.
