import assert from "node:assert/strict";
import { test } from "node:test";
import { HOOK_NOTE, SEARCH_TOOL, systemPrompt, toolDefs } from "../src/index.ts";

test("systemPrompt describes only the tools offered, and with none it names no tool", () => {
  const all = systemPrompt({ tools: toolDefs("claude-sonnet-5-5"), today: "2026/12/01 (Tue)" });
  assert.match(all, /You also have tools: a bash shell .*, a search of all your past chats, and web search and fetch\. Web search and fetch can run code/);
  assert.equal(systemPrompt({ tools: toolDefs("claude-haiku-5-5"), today: "2026/12/01 (Tue)" }), all, "the server tools' versions don't change the text");
  assert.ok(all.endsWith(`no headings or tables. ${HOOK_NOTE}\n\nToday is 2026/12/01 (Tue).`));

  const none = systemPrompt({ tools: [], today: "x" });
  assert.doesNotMatch(none, /tools|bash|search|sandbox/);
  assert.equal(none, all.replace(/ You also have tools:.*?the page closes\./, "").replace(` ${HOOK_NOTE}`, "").replace(" (search_history has the exact words)", "").replace("2026/12/01 (Tue)", "x"));

  assert.match(systemPrompt({ tools: [SEARCH_TOOL], today: "x" }), /You also have tools: a search of all your past chats\. Write like/);
  assert.match(systemPrompt({ tools: [{ name: "bash" }, SEARCH_TOOL], today: "x", notes: ["A note."] }), /shell .* and a search of all your past chats\. When you work in a repo under \/repos, [^\n]*\. Write like[^\n]*\n\nA note\.\n\nToday is x\.$/);
});
