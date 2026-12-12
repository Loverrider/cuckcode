// Known embedding models (GGUF file name -> pooling, prompt format, relevance floor). A file that is not listed here is
// never used: the pooling and the query/document prompts cannot be guessed without producing silently wrong vectors.
import type { EmbedModelProfile } from './embeddings';

export interface SemanticProfile extends EmbedModelProfile {
  /** Relevance floor: semantic hits with a lower cosine similarity are dropped (precision over recall). Calibrated with scripts/eval. */
  minCosine: number;
}

// Measured on the real vault (437 notes, 3166 sections, 40 questions; scripts/eval, 12/12/2026): BM25 alone recall@5 95%,
// MRR 0.82. Hybrid with Qwen3-Embedding-0.6B: recall@5 95%, MRR 0.85 (paraphrases 0.71 -> 0.77), 1.2 GB RAM, 84 ms/query.
// Hybrid with EmbeddingGemma-300M: recall@5 93% (one target BM25 found is lost), MRR 0.83, 0.76 GB, 24 ms/query.
// Qwen3 is the default because it never made retrieval worse; semantic search stays off by default (vaultSemantic)
// because recall@5 did not improve over BM25 on this vault.
export const DEFAULT_EMBED_MODEL = 'Qwen3-Embedding-0.6B-Q8_0.gguf';

export const EMBED_PROFILES: Readonly<Record<string, SemanticProfile>> = {
  'embeddinggemma-300M-Q8_0.gguf': {
    id: 'embeddinggemma-300M-Q8_0',
    pooling: 'mean',
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: none | text: ',
    maxChars: 2000,
    minCosine: 0.35, // highest floor that kept 100% of the 40 targets (drops 5% of the wrong top-5 notes)
  },
  'Qwen3-Embedding-0.6B-Q8_0.gguf': {
    id: 'Qwen3-Embedding-0.6B-Q8_0',
    pooling: 'last',
    queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ',
    docPrefix: '',
    maxChars: 2000,
    minCosine: 0.4, // highest floor that kept 100% of the 40 targets (drops 2% of the wrong top-5 notes)
  },
};

/** A bare *.gguf file name: no path separators, no "..", no drive/stream characters, bounded length. */
export function isEmbedModelFile(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.gguf$/i.test(v) && !v.includes('..');
}

export function embedProfileFor(file: string): SemanticProfile | null {
  return Object.prototype.hasOwnProperty.call(EMBED_PROFILES, file) ? EMBED_PROFILES[file] : null;
}
