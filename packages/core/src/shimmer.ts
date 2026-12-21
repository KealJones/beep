// shimmer (huggingface.co/minishlab/shimmer, MIT) in plain TypeScript: a model2vec sparse retrieval model. A document
// becomes weighted vocabulary tokens, including related tokens it never says ("sister" also gives "siblings"), from
// its own text alone; a query needs no model, just a fixed weight per token. Same math as model2vec's
// SparseStaticModel (sparse.py, 0.12.1). No node-only imports: the caller passes the model files in.

import { wordPiece } from "./embed.ts";

/** A sparse vector: token id to weight. */
export type SparseVector = Map<number, number>;

export interface ShimmerConfig {
  k1: number;
  norm_coefficient: number;
  length_exponent: number;
  max_length?: number;
}

export interface Shimmer {
  encodeDocument(text: string): SparseVector;
  encodeQuery(text: string): SparseVector;
  /** The vocabulary token for an id. */
  token(id: number): string;
}

// model2vec's _POOL_EXPONENT.
const POOL_EXPONENT = 0.7;

/** shimmer from its tokenizer.json, model.safetensors (a CSR matrix: embeddings.indptr/indices/data) and config.json. */
export function shimmer(tokenizerJson: Uint8Array, safetensors: Uint8Array, configJson: Uint8Array): Shimmer {
  const tokenizer = JSON.parse(new TextDecoder().decode(tokenizerJson));
  const config = JSON.parse(new TextDecoder().decode(configJson)) as ShimmerConfig;
  const tokenize = wordPiece(tokenizer);
  const unk = tokenizer.model.vocab[tokenizer.model.unk_token] as number | undefined;
  const tokens = new Map<number, string>(Object.entries(tokenizer.model.vocab as Record<string, number>).map(([w, i]) => [i, w]));
  const { indptr, indices, data } = readCsr(safetensors);
  const rows = indptr.length - 1;
  // Each token's own code value: the matrix's diagonal.
  const diagonal = new Float32Array(rows);
  for (let r = 0; r < rows; r++) for (let k = indptr[r]!; k < indptr[r + 1]!; k++) if (indices[k] === r) diagonal[r] = data[k]!;
  const maxLength = config.max_length ?? 512;

  const counts = (text: string) => {
    const out = new Map<number, number>();
    for (const id of tokenize(text).filter((id) => id !== unk && id < rows).slice(0, maxLength)) out.set(id, (out.get(id) ?? 0) + 1);
    return out;
  };

  return {
    encodeDocument(text) {
      const bag = counts(text);
      let length = 0;
      const pooled: SparseVector = new Map();
      for (const [id, n] of bag) {
        length += n * diagonal[id]!;
        for (let k = indptr[id]!; k < indptr[id + 1]!; k++) pooled.set(indices[k]!, (pooled.get(indices[k]!) ?? 0) + n * data[k]!);
      }
      const norm = Math.max(length, 1) ** -config.length_exponent;
      // BM25's saturation with b = 0, after the power and the length norm.
      for (const [id, w] of pooled) {
        const x = w ** POOL_EXPONENT * norm;
        pooled.set(id, (x * (config.k1 + 1)) / (x + config.k1));
      }
      return pooled;
    },
    encodeQuery(text) {
      const out: SparseVector = new Map();
      for (const [id, n] of counts(text)) if (diagonal[id]! > 0) out.set(id, Math.sqrt(n) * diagonal[id]! ** config.norm_coefficient);
      return out;
    },
    token: (id) => tokens.get(id) ?? "",
  };
}

/** The dot product of two sparse vectors: shimmer's query-document score. */
export function sparseDot(a: SparseVector, b: SparseVector): number {
  let s = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [id, w] of small) s += w * (big.get(id) ?? 0);
  return s;
}

function readCsr(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = Number(view.getBigUint64(0, true));
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength))) as Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }>;
  const start = 8 + headerLength;
  const tensor = (name: string, dtype: string) => {
    const t = header[`embeddings.${name}`];
    if (!t || t.dtype !== dtype) throw new Error(`Expected embeddings.${name} as ${dtype} in shimmer's model.safetensors`);
    const [from, to] = t.data_offsets;
    const at = start + from;
    const n = (to - from) / (dtype === "I64" ? 8 : 4);
    if (dtype === "I64") return Float64Array.from({ length: n }, (_, i) => Number(view.getBigInt64(at + 8 * i, true)));
    if (dtype === "I32") return Int32Array.from({ length: n }, (_, i) => view.getInt32(at + 4 * i, true));
    return Float32Array.from({ length: n }, (_, i) => view.getFloat32(at + 4 * i, true));
  };
  return { indptr: tensor("indptr", "I64"), indices: tensor("indices", "I32"), data: tensor("data", "F32") };
}
