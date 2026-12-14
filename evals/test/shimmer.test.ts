// core's shimmer port against model2vec 0.12.1's SparseStaticModel: the fixture holds Python's document and query
// vectors for the same texts. Needs the model files in evals/data/models/shimmer (from huggingface.co/minishlab/shimmer).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shimmer, sparseDot } from "@beep/core";

const dir = join(import.meta.dirname, "../data/models/shimmer");
const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/shimmer-python.json"), "utf8")) as { texts: string[]; docs: Record<string, number>[]; queries: Record<string, number>[] };

test("shimmer's TypeScript port matches model2vec's Python output", { skip: !existsSync(join(dir, "model.safetensors")) && "no shimmer model files" }, () => {
  const model = shimmer(readFileSync(join(dir, "tokenizer.json")), readFileSync(join(dir, "model.safetensors")), readFileSync(join(dir, "config.json")));
  const same = (got: Map<number, number>, want: Record<string, number>) => {
    assert.deepEqual([...got.keys()].sort((a, b) => a - b), Object.keys(want).map(Number).sort((a, b) => a - b));
    for (const [id, w] of got) assert.ok(Math.abs(w - want[id]!) < 1e-4, `token ${model.token(id)}: ${w} vs ${want[id]}`);
  };
  fixture.texts.forEach((t, i) => same(model.encodeDocument(t), fixture.docs[i]!));
  ["do I have a pet?", "how many siblings do I have?", "Ünïcödé café"].forEach((q, i) => same(model.encodeQuery(q), fixture.queries[i]!));
  // "siblings" reaches the necklace turn that only says "sister".
  assert.ok(sparseDot(model.encodeQuery("how many siblings do I have?"), model.encodeDocument(fixture.texts[1]!)) > 0.5);
});
