// Shared by the claude-cli and BEAM tests: a fake `claude` on PATH (fixtures/fake-claude) and a tiny BEAM conversation.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeamConversation } from "../src/beam.ts";

export const FAKE = new URL("./fixtures/fake-claude", import.meta.url).pathname;
/** The fake on PATH, a config dir of its own and a log of every call; returns the log's reader. */
export function useFake(): () => { args: string[]; stdin: string; cwd: string; env: Record<string, string>; answers?: any[]; mcp?: any; shown?: string[] }[] {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  process.env.PATH = `${FAKE}:${process.env.PATH}`;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "config");
  process.env.FAKE_CLAUDE_LOG = join(dir, "log.jsonl");
  delete process.env.FAKE_CLAUDE_MODE;
  return () => {
    try {
      return readFileSync(process.env.FAKE_CLAUDE_LOG!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
}


export const CONVERSATION: BeamConversation = {
  conversation_id: "7",
  split: "100K",
  sessions: [
    {
      anchor: "March-15-2024",
      turns: [
        { role: "user", content: "My first sprint ends on March 29.", marker: "1,1", id: 0 },
        { role: "assistant", content: "Noted, March 29.", marker: null, id: 1 },
      ],
    },
    {
      anchor: "April-05-2024",
      turns: [
        { role: "user", content: "The dashboard API now averages 250ms.", marker: "2,1", id: 2 },
        { role: "assistant", content: "Nice improvement.", marker: null, id: 3 },
      ],
    },
  ],
  questions: [
    { category: "information_extraction", question: "When does my first sprint end?", answer: "March 29.", rubric: ["LLM response should state: March 29"], source_chat_ids: [0] },
    { category: "knowledge_update", question: "What's the dashboard API's response time?", answer: "250ms", rubric: ["LLM response should state: 250ms"], source_chat_ids: { original_info: [0], updated_info: [2] } },
    { category: "abstention", question: "What did user feedback change?", ideal_response: "There is no information about that.", rubric: ["Based on the provided chat, there is no information"] },
    { category: "contradiction_resolution", question: "Have I written Flask routes?", ideal_answer: "You said both; which is it?", rubric: ["LLM response should state: there is contradictory information"] },
  ],
};

