import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verdict } from "../../scripts/recall-verdict.ts";

const report = readFileSync(new URL("../results/longmemeval-s-dev50-recall.md", import.meta.url), "utf8");

test("the recall verdict says better, worse or no change, in questions", () => {
  assert.match(verdict(report, report), /^⚪ \*\*No change/);
  // claude 83.0% → 85.1% is one more question of 47.
  const better = report.replace("| claude | 8,000 | 93.8% | 88.7% | 83.0% |", "| claude | 8,000 | 93.8% | 88.7% | 85.1% |");
  assert.match(verdict(report, better), /^🟢 \*\*Better[^\n]*2\.1%/);
  assert.match(verdict(report, better), /\| claude \| 83\.0% → 85\.1% \| \+1 question \|/);
  assert.match(verdict(better, report), /^🔴 \*\*Worse/);
  assert.match(verdict(report, better.replace("| small-local | 2,500 | 79.6% | 73.6% | 68.1% |", "| small-local | 2,500 | 79.6% | 73.6% | 66.0% |")), /^🟡 \*\*Mixed/);
});
