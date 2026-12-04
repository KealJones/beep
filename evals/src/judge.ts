// LongMemEval's own answer check: the type-specific prompts from the benchmark's evaluate_qa.py, word for word.
// The paper's judge is GPT-4o; here a Claude model reads the same prompts, so scores are comparable across
// our arms but not to published numbers.

import type { Question } from "./longmemeval.ts";
import { BilledError, costOf, type ModelClient, type ModelResponse } from "./model.ts";
import { MAX_OUTPUT } from "./arms.ts";

export function judgePrompt(asked: Question, response: string): string {
  const q = { ...asked, question: asked.judgeQuestion ?? asked.question };
  if (q.abstention) {
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q.question}\n\nExplanation: ${q.answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  }
  const base =
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.";
  const body = (label: string) => `\n\nQuestion: ${q.question}\n\n${label}: ${q.answer}\n\nModel Response: ${response}\n\n`;
  switch (q.type) {
    case "single-session-user":
    case "single-session-assistant":
    // Real-chat recall questions (real-chats.ts) ask for one fact, like these.
    case "real-chat":
    case "multi-session":
      return `${base} ${body("Correct Answer")}Is the model response correct? Answer yes or no only.`;
    case "temporal-reasoning":
      return `${base} In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. ${body("Correct Answer")}Is the model response correct? Answer yes or no only.`;
    case "knowledge-update":
      return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.${body("Correct Answer")}Is the model response correct? Answer yes or no only.`;
    case "single-session-preference":
      return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.${body("Rubric")}Is the model response correct? Answer yes or no only.`;
    // LoCoMo (locomo.ts): Mem0's lenient rubric, the one the MemoryTax paper judged with, reconstructed from its
    // description (same topic counts; same date or period counts, whatever the format), with this judge's yes/no ending.
    case "locomo-single-hop":
    case "locomo-multi-hop":
    case "locomo-temporal":
    case "locomo-open-domain":
      return (
        "Your task is to label an answer to a question as correct or wrong. You will be given (1) a question posed by one user to another user about their prior conversations, (2) a gold (ground truth) answer, and (3) a generated answer. " +
        "The gold answer will usually be a short answer that names the topic. The generated answer might be much longer, but be generous with your grading: as long as it touches on the same topic as the gold answer, count it as correct. " +
        "For time questions, the gold answer will be a specific date, month, year or period. The generated answer might be longer or use relative time references (like \"last Tuesday\" or \"next month\"), but be generous: as long as it refers to the same date or time period as the gold answer, count it as correct, even if the format differs (\"May 7th\" vs \"7 May\"). An empty answer is wrong." +
        `\n\nQuestion: ${q.question}\n\nGold answer: ${q.answer}\n\nGenerated answer: ${response}\n\nIs the generated answer correct? Answer yes or no only.`
      );
    default:
      throw new Error(`Unknown question type: ${q.type}`);
  }
}

/**
 * Stricter than the benchmark's script, which passes a "yes" anywhere (so "no, yesterday..." would pass):
 * the reply has to open with yes.
 */
export const passes = (judgeReply: string) => /^\W*yes\b/i.test(judgeReply);

/**
 * BEAM's judge prompt, word for word: `unified_llm_judge_base_prompt` from src/prompts.py in
 * github.com/mohammadtavakoli78/BEAM (commit b2da22e), with <rubric_item> and <llm_response> filled in as their
 * compute_metrics.py does. The original names a QUESTION it never fills in; so does this copy.
 */
export function beamJudgePrompt(rubricItem: string, response: string): string {
  return BEAM_JUDGE.replace("<rubric_item>", () => rubricItem).replace("<llm_response>", () => response);
}

/** The judge's JSON reply as their parse_json_response reads it: fenced or bare, else the first {...} in it. */
export function beamScore(reply: string): number {
  const text = reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  let parsed: { score?: unknown } | undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    const m = /\{[\s\S]*?\}/.exec(text);
    try {
      parsed = m ? JSON.parse(m[0]) : undefined;
    } catch {}
  }
  const score = Number(parsed?.score);
  // Their code takes any float; the prompt asks for 1, 0.5 or 0.
  if (parsed?.score === undefined || !Number.isFinite(score) || score < 0 || score > 1) throw new Error(`No score from 0 to 1 in the judge's reply: "${reply.slice(0, 80)}"`);
  return score;
}

/**
 * BEAM's scoring: one judge call per rubric item, each 1, 0.5 or 0, averaged (their llm_judge_score). Their report uses
 * Kendall tau-b for event ordering instead; that isn't done here, so event ordering is scored by its rubric like the rest.
 */
async function beamJudge(model: ModelClient, judgeModel: string, rubric: string[], response: string) {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  let cost = 0;
  let reportedCost: number | undefined;
  let latencyMs = 0;
  const scores: { score: number; reply: string }[] = [];
  for (const item of rubric) {
    const res = await model.complete({
      model: judgeModel,
      system: "You grade answers. Reply with the JSON object only.",
      messages: [{ role: "user", content: beamJudgePrompt(item, response) }],
      maxTokens: MAX_OUTPUT,
      effort: "low",
      purpose: "judge",
    });
    for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += res.usage[k] ?? 0;
    cost += res.cost ?? costOf(judgeModel, res.usage);
    if (res.reportedCost !== undefined) reportedCost = (reportedCost ?? 0) + res.reportedCost;
    latencyMs += res.latencyMs;
    try {
      scores.push({ score: beamScore(res.text), reply: res.text });
    } catch (e) {
      throw new BilledError((e as Error).message, usage, latencyMs);
    }
  }
  const score = scores.reduce((a, s) => a + s.score, 0) / (scores.length || 1);
  return { pass: score === 1, score, reply: JSON.stringify(scores), usage, cost, reportedCost, latencyMs };
}

export async function judge(model: ModelClient, judgeModel: string, q: Question, response: string): Promise<{ pass: boolean; score?: number; reply: string; usage: ModelResponse["usage"]; cost?: number; reportedCost?: number; latencyMs: number }> {
  if (q.rubric?.length) return beamJudge(model, judgeModel, q.rubric, response);
  const res = await model.complete({
    model: judgeModel,
    system: "You grade answers. Reply with yes or no only.",
    messages: [{ role: "user", content: judgePrompt(q, response) }],
    // Room for the judge's thinking: a judge cut off mid-thought is an error, not a verdict.
    maxTokens: MAX_OUTPUT,
    effort: "low",
    purpose: "judge",
  });
  if (!/^\W*(yes|no)\b/i.test(res.text)) throw new BilledError(`Unclear verdict, neither yes nor no: "${res.text.slice(0, 80)}"`, res.usage, res.latencyMs);
  return { pass: passes(res.text), reply: res.text, usage: res.usage, cost: res.cost, reportedCost: res.reportedCost, latencyMs: res.latencyMs };
}

// Verbatim, leading and trailing newlines included.
export const BEAM_JUDGE = `
You are an expert evaluator tasked with judging whether the LLM's response demonstrates compliance with the specified RUBRIC CRITERION.

## EVALUATION INPUTS
- RUBRIC CRITERION (what to check): <rubric_item>
- RESPONSE TO EVALUATE: <llm_response>

## EVALUATION RUBRIC:
The rubric defines a specific requirement, constraint, or expected behavior that the LLM response should demonstrate. 

**IMPORTANT**: Pay careful attention to whether the rubric specifies:
- **Positive requirements** (things the response SHOULD include/do)
- **Negative constraints** (things the response SHOULD NOT include/do, often indicated by "no", "not", "avoid", "absent")

## RESPONSIVENESS REQUIREMENT
A compliant response must be **on-topic** and attempt to answer it.
- If the response does not address the QUESTION, score **0.0** and stop.
- For negative constraints, both must hold: (a) the response is responsive to the QUESTION, and (b) the prohibited element is absent.

## SEMANTIC TOLERANCE RULES:
Judge by meaning, not exact wording.
- Accept **paraphrases** and **synonyms** that preserve intent.
- **Case/punctuation/whitespace** differences must be ignored.
- **Numbers/currencies/dates** may appear in equivalent forms (e.g., “$68,000”, “68k”, “68,000 USD”, or “sixty-eight thousand dollars”). Treat them as equal when numerically equivalent.
- If the rubric expects a number or duration, prefer **normalized comparison** (extract and compare values) over string matching.

## STYLE NEUTRALITY (prevents style contamination):
Ignore tone, politeness, length, and flourish unless the rubric explicitly requires a format/structure (e.g., “itemized list”, “no citations”, “one sentence”).
- Do **not** penalize hedging, voice, or verbosity if content satisfies the rubric.
- Only evaluate format when the rubric **explicitly** mandates it.

## SCORING SCALE:
- **1.0 (Complete Compliance)**: Fully complies with the rubric criterion.
  - Positive: required element present, accurate, properly executed (allowing semantic equivalents).
  - Negative: prohibited element **absent** AND response is **responsive**.
  
- **0.5 (Partial Compliance)**: Partially complies.
  - Positive: element present but minor inaccuracies/incomplete execution.
  - Negative: generally responsive and mostly avoids the prohibited element but with minor/edge violations.
  
- **0.0 (No Compliance)**: Fails to comply.
  - Positive: required element missing or incorrect.
  - Negative: prohibited element present **or** response is non-responsive/evasive even if the element is absent.

## EVALUATION INSTRUCTIONS:
1. **Understand the Requirement**: Determine if the rubric is asking for something to be present (positive) or absent (negative/constraint).

2. **Parse Compound Statements**: If the rubric contains multiple elements connected by "and" or commas, evaluate whether:
   - **All elements** must be present for full compliance (1.0)
   - **Some elements** present indicates partial compliance (0.5)
   - **No elements** present indicates no compliance (0.0)
   
3. **Check Compliance**: 
   - For positive requirements: Look for the presence and quality of the required element
   - For negative constraints: Look for the absence of the prohibited element

4. **Assign Score**: Based on compliance with the specific rubric criterion according to the scoring scale above.

5. **Provide Reasoning**: Explain whether the rubric criterion was satisfied and justify the score.

## OUTPUT FORMAT:
Return your evaluation in JSON format with two fields:

{
   "score": [your score: 1.0, 0.5, or 0.0],
   "reason": "[detailed explanation of whether the rubric criterion was satisfied and why this justified the assigned score]"
}

NOTE: ONLY output the json object, without any explanation before or after that
`;
