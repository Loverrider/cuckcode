// Known embedding models (GGUF file name -> pooling, prompt format, relevance floor). A file that is not listed here is
// never used: the pooling and the query/document prompts cannot be guessed without producing silently wrong vectors.
import type { EmbedModelProfile } from './embeddings';

export interface SemanticProfile extends EmbedModelProfile {
  /** Relevance floor: semantic hits with a lower cosine similarity are dropped (precision over recall). Calibrated with scripts/eval. */
  minCosine: number;
}

export const DEFAULT_EMBED_MODEL = 'embeddinggemma-300M-Q8_0.gguf';

export const EMBED_PROFILES: Readonly<Record<string, SemanticProfile>> = {
  'embeddinggemma-300M-Q8_0.gguf': {
    id: 'embeddinggemma-300M-Q8_0',
    pooling: 'mean',
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: none | text: ',
    maxChars: 2000,
    minCosine: 0,
  },
  'Qwen3-Embedding-0.6B-Q8_0.gguf': {
    id: 'Qwen3-Embedding-0.6B-Q8_0',
    pooling: 'last',
    queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ',
    docPrefix: '',
    maxChars: 2000,
    minCosine: 0,
  },
};

/** A bare *.gguf file name: no path separators, no "..", no drive/stream characters, bounded length. */
export function isEmbedModelFile(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.gguf$/i.test(v) && !v.includes('..');
}

export function embedProfileFor(file: string): SemanticProfile | null {
  return Object.prototype.hasOwnProperty.call(EMBED_PROFILES, file) ? EMBED_PROFILES[file] : null;
}
