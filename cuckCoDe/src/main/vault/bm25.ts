// BM25 over retrieval units (sections), incremental add/remove (pure). k1=1.2, b=0.75, title/heading weight x2.5.

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const TITLE_WEIGHT = 2.5;

const STOPWORDS = new Set(
  (
    'il lo la le gli un una uno di del della dei delle da in con su per tra fra che non come anche piu pi e ed o ma se si al alla ai ' +
    'agli nel nella sono sei era ho ha hanno questo questa questi queste quello cosa fare fatto ' +
    'the a an of to in on for and or but is are was were be been it this that these those with as at by from not no do does ' +
    'i you he she we they my your its our their will can may'
  ).split(/\s+/),
);

/** Lowercase, accent-stripped, alphanumeric split, short stopword list, light stemming (> 7 chars truncated to 6). */
export function tokenize(text: string): string[] {
  const norm = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const out: string[] = [];
  for (const raw of norm.split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(raw.length > 7 ? raw.slice(0, 6) : raw);
  }
  return out;
}

export interface Bm25Hit {
  id: number;
  score: number;
}

interface DocInfo {
  len: number;
  tf: Map<string, number>;
}

export class Bm25Index {
  private docs = new Map<number, DocInfo>();
  private postings = new Map<string, Map<number, number>>();
  private totalLen = 0;

  get size(): number {
    return this.docs.size;
  }

  has(id: number): boolean {
    return this.docs.has(id);
  }

  /** `weighted` tokens (title + heading) count TITLE_WEIGHT times. */
  add(id: number, bodyTokens: readonly string[], weightedTokens: readonly string[] = []): void {
    if (this.docs.has(id)) this.remove(id);
    const tf = new Map<string, number>();
    for (const t of bodyTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of weightedTokens) tf.set(t, (tf.get(t) ?? 0) + TITLE_WEIGHT);
    const len = bodyTokens.length + weightedTokens.length * TITLE_WEIGHT;
    this.docs.set(id, { len, tf });
    this.totalLen += len;
    for (const [t, f] of tf) {
      let p = this.postings.get(t);
      if (!p) this.postings.set(t, (p = new Map()));
      p.set(id, f);
    }
  }

  remove(id: number): void {
    const d = this.docs.get(id);
    if (!d) return;
    for (const t of d.tf.keys()) {
      const p = this.postings.get(t);
      if (!p) continue;
      p.delete(id);
      if (p.size === 0) this.postings.delete(t);
    }
    this.totalLen -= d.len;
    this.docs.delete(id);
  }

  /** Ranked hits for the (already tokenized) query terms. `accept` filters document ids before scoring is kept. */
  search(queryTokens: readonly string[], opts: { limit?: number; accept?: (id: number) => boolean } = {}): Bm25Hit[] {
    const n = this.docs.size;
    if (n === 0 || queryTokens.length === 0) return [];
    const avg = this.totalLen / n || 1;
    const scores = new Map<number, number>();
    for (const term of new Set(queryTokens)) {
      const p = this.postings.get(term);
      if (!p) continue;
      const df = p.size;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [id, f] of p) {
        if (opts.accept && !opts.accept(id)) continue;
        const d = this.docs.get(id);
        if (!d) continue;
        const s = idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.len) / avg)));
        scores.set(id, (scores.get(id) ?? 0) + s);
      }
    }
    const hits: Bm25Hit[] = [];
    for (const [id, score] of scores) hits.push({ id, score });
    hits.sort((a, b) => b.score - a.score || a.id - b.id);
    return opts.limit ? hits.slice(0, opts.limit) : hits;
  }
}
