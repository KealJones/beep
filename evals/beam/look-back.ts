// The look-back alone over BEAM conversations, through claude -p (Claude Haiku, a few calls per conversation, no reader):
// what it saved, and what each question's packet shows of it, to tell a note it never saved from one the packet left out.
// node --experimental-strip-types evals/beam/look-back.ts --conversations 10 [--split 100K] [--claude clause] [--type preference_following]
// --answers <dir> reads a subagent run's answers instead of calling claude -p (point it at a copy: it clears <dir>/pending).

import { parseArgs } from "node:util";
import { buildPacket, GIST_CUE, NOTES, profileByName, RULE_CUE, TIMELINE } from "@beep/core";
import { askedAt, lookBack } from "../src/arms.ts";
import { beamQuestions, loadBeamFile, pickConversations } from "../src/beam.ts";
import { ClaudeCliModel } from "../src/claude-cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { SubagentModel } from "../src/subagent.ts";

const { values } = parseArgs({
  options: {
    conversations: { type: "string" },
    split: { type: "string", default: "100K" },
    claude: { type: "string", default: "claude" },
    type: { type: "string" },
    answers: { type: "string" },
  },
});
if (!values.conversations) {
  console.error("--conversations <ids> is required, like --conversations 10");
  process.exit(1);
}
const profile = profileByName("claude")!;
const embed = embedderFor(profile);
const model = values.answers ? new SubagentModel(values.answers) : new ClaudeCliModel({ bin: values.claude });
const lookBacks = new Map();
for (const c of pickConversations(loadBeamFile(`evals/data/beam/${values.split}.jsonl`), { conversations: values.conversations.split(",") })) {
  const qs = beamQuestions(c).filter((q) => !values.type || q.type === values.type);
  if (!qs.length) continue;
  const { notes, calls } = await lookBack(qs[0]!, { model, reader: "", profile, lookBacks });
  if ("fatal" in model && model.fatal) throw model.fatal;
  const gists = notes.filter((n) => n.cue === GIST_CUE).length;
  const rules = notes.filter((n) => n.cue === RULE_CUE).length;
  console.log(`\n== conversation ${c.conversation_id}: ${calls.length} look-back calls (one per stretch), ${gists} gists, ${notes.length - gists - rules} notes, ${rules} rules`);
  for (const n of notes) console.log(`  ${n.cue === RULE_CUE ? "rule" : n.cue === GIST_CUE ? "gist" : n.reaction ? `reaction, ${n.topic}:` : "note"} [${n.date ?? "?"}] ${n.cue ? "" : `${n.topic}: `}${n.value}`);
  for (const q of qs) {
    const text = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, now: askedAt(q), embed, notes }).text;
    // The packet's Notes and rules sections: from their heading to the next blank line.
    const sections = [...text.matchAll(/^[^\n]*\n(?:.+\n?)*/gm)].map((m) => m[0].trim()).filter((s) => s.startsWith(NOTES) || s.startsWith(TIMELINE) || s.startsWith("Standing rules from"));
    console.log(`\n-- ${q.id}: ${q.question.slice(0, 120)}`);
    console.log(sections.length ? sections.join("\n") : "  (no notes or rules in the packet)");
  }
}
