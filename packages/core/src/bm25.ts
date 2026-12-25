// Plain BM25. The keyword half of the planned hybrid search; the embedding half comes later.

export interface Hit<T> {
  item: T;
  score: number;
  matched: string[];
}

export function countWords(words: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  return counts;
}

export class Bm25<T> {
  private docs: { item: T; tf: ReadonlyMap<string, number>; length: number }[] = [];
  /** How many units have a word, counted when it's first asked for: a query has a few words, a history many thousands. */
  private df = new Map<string, number>();
  private totalLength = 0;

  private k1 = 1.2;
  private b = 0.75;

  /** length overrides the document length BM25 normalizes by (a denoised key judged at its full text's length). */
  add(item: T, words: string[], length = words.length): void {
    this.addCounted(item, countWords(words), length);
  }

  /** The same for words already counted, so a caller can keep the counts between searches. */
  addCounted(item: T, tf: ReadonlyMap<string, number>, length: number): void {
    this.df.clear();
    this.docs.push({ item, tf, length });
    this.totalLength += length;
  }

  /** Rarity of a word in this index. A word in no unit gets the highest value. */
  idf(term: string): number {
    const n = this.docs.length;
    let df = this.df.get(term);
    if (df === undefined) this.df.set(term, (df = this.docs.reduce((sum, d) => sum + (d.tf.has(term) ? 1 : 0), 0)));
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  /** The most any unit could score on these words (every word matched, at saturation), so score ÷ ceiling is absolute. */
  ceiling(query: string[]): number {
    return [...new Set(query)].reduce((sum, t) => sum + this.idf(t) * (this.k1 + 1), 0);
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
        score += (weight(t) * this.idf(t) * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * doc.length) / avg));
        matched.push(t);
      }
      if (score > 0) hits.push({ item: doc.item, score, matched });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}
