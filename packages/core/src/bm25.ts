// Plain BM25. The keyword half of the planned hybrid search; the embedding half comes later.

export interface Hit<T> {
  item: T;
  score: number;
  matched: string[];
}

export const K1 = 1.2;
export const B = 0.75;

/** A word's rarity among `n` units when `df` of them hold it. A word in no unit gets the highest value. */
export const idfOf = (n: number, df: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

/** One word's share of a unit's score. The history index (history-index.ts) scores with this too, so both agree to the bit. */
export const termScore = (weight: number, idf: number, f: number, length: number, avg: number) => (weight * idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * length) / avg));

export class Bm25<T> {
  private docs: { item: T; tf: Map<string, number>; length: number }[] = [];
  private df = new Map<string, number>();
  private totalLength = 0;

  /** length overrides the document length BM25 normalizes by (a denoised key judged at its full text's length). */
  add(item: T, words: string[], length = words.length): void {
    const tf = new Map<string, number>();
    for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const w of tf.keys()) this.df.set(w, (this.df.get(w) ?? 0) + 1);
    this.docs.push({ item, tf, length });
    this.totalLength += length;
  }

  /** Rarity of a word in this index. A word in no unit gets the highest value. */
  idf(term: string): number {
    return idfOf(this.docs.length, this.df.get(term) ?? 0);
  }

  /** The most any unit could score on these words (every word matched, at saturation), so score ÷ ceiling is absolute. */
  ceiling(query: string[]): number {
    return [...new Set(query)].reduce((sum, t) => sum + this.idf(t) * (K1 + 1), 0);
  }

  /** Every word in the index. */
  vocab(): IterableIterator<string> {
    return this.df.keys();
  }

  /** extra: more words to score, each counted at its weight (a word close in meaning to one in the query). */
  search(query: string[], limit = Infinity, extra?: ReadonlyMap<string, number>): Hit<T>[] {
    const n = this.docs.length;
    if (n === 0) return [];
    const avg = this.totalLength / n || 1;
    const terms = [...new Set([...query, ...(extra?.keys() ?? [])])];
    const weight = (t: string) => (query.includes(t) ? 1 : (extra?.get(t) ?? 1));
    const hits: Hit<T>[] = [];
    for (const doc of this.docs) {
      let score = 0;
      const matched: string[] = [];
      for (const t of terms) {
        const f = doc.tf.get(t);
        if (!f) continue;
        score += termScore(weight(t), this.idf(t), f, doc.length, avg);
        matched.push(t);
      }
      if (score > 0) hits.push({ item: doc.item, score, matched });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}
