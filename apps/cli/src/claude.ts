// `beep chat` on a Claude plan, with no API key: every model call is one `claude -p` through the evals' own claude-cli
// backend, so the chat and the BEAM runs reach Claude the same way (Beep's tools as text calls, Claude Code's own off).
import type { Provider, ReplyBlock } from "@beep/core";
import { ClaudeCliModel } from "@beep/evals/claude-cli";

type Request = Parameters<ClaudeCliModel["complete"]>[0];

export function claudeProvider(bin?: string): Provider {
  const cli = new ClaudeCliModel({ bin });
  return {
    name: "Claude Code",
    // Web search and fetch are Anthropic server tools, which `claude -p` can't run for us.
    serverTools: false,
    // The plan's usage limits, not per-token billing: no spending cap, and the cost meter stays out of it.
    metered: false,
    // shortcut: req.signal isn't passed on, so Ctrl-C stops the turn but the running `claude -p` finishes; kill the child if that bites.
    async call(req) {
      const r = await cli.complete({ model: req.model, system: req.system, messages: req.messages as Request["messages"], tools: req.tools as Request["tools"], toolChoice: req.toolChoice, maxTokens: req.maxTokens, purpose: "reader" });
      return { content: r.content as ReplyBlock[], stop_reason: r.toolCalls.length ? "tool_use" : "end_turn", usage: { input_tokens: r.usage.input, output_tokens: r.usage.output } };
    },
  };
}
