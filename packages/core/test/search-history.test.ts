import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPacket, estimateTokens, PROFILES, retrieveHistory, searchHistory, type Session } from "../src/index.ts";

const history: Session[] = [
  { id: "a", date: "2024/01/02", turns: [{ role: "user", content: "My favorite BBQ sauce is Kansas City Masterpiece, smoky and sweet." }, { role: "assistant", content: "Great pick for ribs." }] },
  { id: "b", date: "2024/02/03", turns: [{ role: "user", content: "I repotted the fern on the balcony today." }, { role: "assistant", content: "Ferns like shade." }] },
];

test("search_history is the packet's retrieval: what the packet would bring, and nothing where it abstains", () => {
  const strong = searchHistory(history, "Which BBQ sauce do I like?", PROFILES.claude);
  assert.match(strong, /Kansas City Masterpiece/);
  assert.doesNotMatch(strong, /balcony/);
  const packet = buildPacket({ history, message: "Which BBQ sauce do I like?", profile: PROFILES.claude });
  assert.deepEqual(retrieveHistory(history, "Which BBQ sauce do I like?", PROFILES.claude, undefined, { budget: packet.searchBudget }).segments, packet.segments);
  // The packet leaves a weak match out, so the tool does too, instead of handing it back marked low confidence.
  assert.deepEqual(buildPacket({ history, message: "Did I mention the balcony door lock?", profile: PROFILES.claude }).segments, []);
  assert.equal(searchHistory(history, "Did I mention the balcony door lock?", PROFILES.claude), "No matches.");
  assert.equal(searchHistory(history, "quantum chromodynamics", PROFILES.claude), "No matches.");
});

test("search_history applies the packet's embedding veto", () => {
  const query = "Which BBQ sauce do I like?";
  // Fake embedders: `near` points text naming Kansas the query's way, `far` points every unit away.
  const near = (t: string) => new Float32Array(t.includes("Kansas") || t === query ? [1, 0] : [0, 1]);
  const far = (t: string) => new Float32Array(t === query ? [1, 0] : [0, 1]);
  const profile = { ...PROFILES.claude, embedSim: "maxsim" as const, embedFloor: 0.5 };
  assert.match(searchHistory(history, query, profile, near), /Kansas/);
  assert.equal(searchHistory(history, query, profile, far), "No matches.");
  assert.match(searchHistory(history, query, { ...profile, embedFloor: 0 }, far), /Kansas/);
  assert.equal(searchHistory(history, query, profile), searchHistory(history, query, { ...profile, embedFloor: 0 }, far), "no embedder, no veto");
});

test("search_history fills the budget it's given, whole units only", () => {
  const many: Session[] = Array.from({ length: 6 }, (_, i) => ({
    id: `m${i}`,
    date: `2024/03/0${i + 1}`,
    turns: [{ role: "user", content: `Maria's wedding: note ${i} about the vineyard venue in Sonoma.` }, { role: "assistant", content: "Noted for the wedding." }],
  }));
  const query = "Maria wedding vineyard venue Sonoma";
  const full = retrieveHistory(many, query, PROFILES.claude);
  assert.equal(full.segments.length, 6, "every unit the packet would take, not a top 3");
  // Room for one unit as rendered (turn IDs included), not two.
  const budget = estimateTokens("\n" + full.text.split("\n\n")[0]!) + 5;
  const one = retrieveHistory(many, query, PROFILES.claude, undefined, { budget });
  assert.equal(one.segments.length, 1);
  assert.ok(one.text.length / 3.5 <= budget);
});
