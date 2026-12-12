// Local semantic search over vault sections: embedding client (OpenAI-style /v1/embeddings), persistent vector store,
// incremental sync and reciprocal rank fusion. Pure Node built-ins; no model knowledge beyond the profile passed in.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isLoopbackUrl } from '../agent/security';
import { writeFileDurable } from '../agent/goal-report';

export interface EmbedModelProfile {
  id: string;
  pooling: 'mean' | 'last' | 'cls';
  queryPrefix: string;
  docPrefix: string;
  maxChars: number;
}

export const GENERIC_EMBED_PROFILE: EmbedModelProfile = { id: 'generic', pooling: 'mean', queryPrefix: '', docPrefix: '', maxChars: 2000 };

export function textHash(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/** Store file name for a vault root + model: sha1(root|modelId). */
export function storeName(vaultRealRoot: string, modelId: string): string {
  return textHash(`${vaultRealRoot}|${modelId}`);
}

function normalise(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

// ---------------------------------------------------------------- client
export interface EmbeddingClientOptions {
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export class EmbeddingClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, opts: EmbeddingClientOptions) {
    if (!isLoopbackUrl(baseUrl)) throw new Error(`Embedding server URL must be loopback: ${baseUrl}`);
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** fetch with timeout + external abort; returns the response and a cleanup. */
  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, this.timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      if (timedOut) throw new Error(`Embedding request timed out after ${this.timeoutMs} ms`);
      if (signal?.aborted) throw new Error('Embedding request aborted');
      throw new Error(`Embedding request failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const res = await this.request(
      `${this.baseUrl}/v1/embeddings`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: texts, model: 'embed' }) },
      signal,
    );
    if (res.status !== 200) {
      await res.text().catch(() => '');
      throw new Error(`Embedding server returned HTTP ${res.status}`);
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new Error('Embedding server returned malformed JSON');
    }
    const data = (json as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) throw new Error('Embedding response has no data array');
    if (data.length !== texts.length) throw new Error(`Embedding count mismatch: expected ${texts.length}, got ${data.length}`);
    const rows = data.map((d, i) => {
      const item = d as { index?: unknown; embedding?: unknown };
      if (!item || !Array.isArray(item.embedding) || item.embedding.length === 0 || !item.embedding.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        throw new Error('Embedding response contains an invalid vector');
      }
      return { index: typeof item.index === 'number' ? item.index : i, embedding: item.embedding as number[] };
    });
    rows.sort((a, b) => a.index - b.index);
    const dim = rows[0].embedding.length;
    return rows.map((r) => {
      if (r.embedding.length !== dim) throw new Error(`Embedding dimension mismatch: ${dim} vs ${r.embedding.length}`);
      return normalise(Float32Array.from(r.embedding));
    });
  }

  async health(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.request(`${this.baseUrl}/health`, { method: 'GET' }, signal);
      await res.text().catch(() => '');
      return res.status === 200;
    } catch {
      return false;
    }
  }
}

export async function embedQuery(client: EmbeddingClient, profile: EmbedModelProfile, query: string, signal?: AbortSignal): Promise<Float32Array> {
  const [v] = await client.embed([profile.queryPrefix + query], signal);
  if (!v) throw new Error('Embedding server returned no vector for the query');
  return v;
}

// ---------------------------------------------------------------- store
export interface ScoredKey {
  key: string;
  score: number;
}

export class EmbeddingStore {
  private _dim = 0;
  private keyList: string[] = [];
  private hashList: string[] = [];
  private index = new Map<string, number>();
  private matrix = new Float32Array(0);

  constructor(readonly model = 'generic') {}

  get dim(): number {
    return this._dim;
  }
  get size(): number {
    return this.keyList.length;
  }
  keys(): string[] {
    return [...this.keyList];
  }
  has(key: string, hash: string): boolean {
    const i = this.index.get(key);
    return i !== undefined && this.hashList[i] === hash;
  }

  upsert(key: string, hash: string, vec: Float32Array): void {
    if (this._dim === 0) this._dim = vec.length;
    if (vec.length !== this._dim) throw new Error(`Vector dimension ${vec.length} does not match store dimension ${this._dim}`);
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.keyList.length;
      if ((i + 1) * this._dim > this.matrix.length) {
        const grown = new Float32Array(Math.max(16, i * 2 + 1) * this._dim);
        grown.set(this.matrix);
        this.matrix = grown;
      }
      this.keyList.push(key);
      this.hashList.push(hash);
      this.index.set(key, i);
    } else {
      this.hashList[i] = hash;
    }
    this.matrix.set(vec, i * this._dim);
  }

  remove(key: string): boolean {
    const i = this.index.get(key);
    if (i === undefined) return false;
    const last = this.keyList.length - 1;
    if (i !== last) {
      this.matrix.copyWithin(i * this._dim, last * this._dim, (last + 1) * this._dim);
      this.keyList[i] = this.keyList[last];
      this.hashList[i] = this.hashList[last];
      this.index.set(this.keyList[i], i);
    }
    this.keyList.pop();
    this.hashList.pop();
    this.index.delete(key);
    return true;
  }

  topK(query: Float32Array, k: number, filter?: (key: string) => boolean): ScoredKey[] {
    if (this.size === 0 || k <= 0 || query.length !== this._dim) return [];
    const d = this._dim;
    const out: ScoredKey[] = [];
    for (let i = 0; i < this.keyList.length; i++) {
      const key = this.keyList[i];
      if (filter && !filter(key)) continue;
      let dot = 0;
      const off = i * d;
      for (let j = 0; j < d; j++) dot += this.matrix[off + j] * query[j];
      out.push({ key, score: dot });
    }
    out.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out.slice(0, k);
  }

  async save(dir: string, name: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    const binPath = path.join(dir, `${name}.bin`);
    const used = this.matrix.subarray(0, this.size * this._dim);
    const bytes = Buffer.from(used.buffer, used.byteOffset, used.byteLength);
    const tmp = `${binPath}.${process.pid}.tmp`;
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, binPath);
    const meta = { version: 1, model: this.model, dim: this._dim, keys: this.keyList, hashes: this.hashList };
    await writeFileDurable(path.join(dir, `${name}.json`), JSON.stringify(meta));
  }

  /** Never throws on bad files: returns an empty store instead. */
  static async load(dir: string, name: string, expectModel: string): Promise<EmbeddingStore> {
    const empty = new EmbeddingStore(expectModel);
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, `${name}.json`), 'utf8')) as {
        version?: unknown; model?: unknown; dim?: unknown; keys?: unknown; hashes?: unknown;
      };
      if (meta.version !== 1 || meta.model !== expectModel) return empty;
      const { dim, keys, hashes } = meta;
      if (typeof dim !== 'number' || !Number.isInteger(dim) || dim < 0) return empty;
      if (!Array.isArray(keys) || !Array.isArray(hashes) || keys.length !== hashes.length) return empty;
      if (!keys.every((x) => typeof x === 'string') || !hashes.every((x) => typeof x === 'string')) return empty;
      if (new Set(keys).size !== keys.length) return empty;
      const buf = await fs.readFile(path.join(dir, `${name}.bin`));
      if (buf.byteLength !== keys.length * dim * 4) return empty;
      if (keys.length > 0 && dim === 0) return empty;
      const store = new EmbeddingStore(expectModel);
      store._dim = dim;
      store.matrix = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      store.keyList = keys as string[];
      store.hashList = hashes as string[];
      store.keyList.forEach((k, i) => store.index.set(k, i));
      if (!store.matrix.every((x) => Number.isFinite(x))) return empty;
      return store;
    } catch {
      return empty;
    }
  }
}

// ---------------------------------------------------------------- sync
export interface SyncOptions {
  batchSize?: number;
  signal?: AbortSignal;
  isBusy?: () => boolean;
  onProgress?: (done: number, total: number) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface SyncResult {
  embedded: number;
  removed: number;
  skipped: number;
  aborted: boolean;
}

const BUSY_POLL_MS = 500;

export async function syncStore(
  store: EmbeddingStore,
  sections: { key: string; text: string }[],
  client: EmbeddingClient,
  profile: EmbedModelProfile,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 16);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const result: SyncResult = { embedded: 0, removed: 0, skipped: 0, aborted: false };

  const present = new Set(sections.map((s) => s.key));
  for (const key of store.keys()) {
    if (!present.has(key)) {
      store.remove(key);
      result.removed++;
    }
  }

  const todo: { key: string; hash: string; input: string }[] = [];
  for (const s of sections) {
    const input = profile.docPrefix + s.text.slice(0, profile.maxChars);
    const hash = textHash(input);
    if (store.has(s.key, hash)) result.skipped++;
    else todo.push({ key: s.key, hash, input });
  }

  const total = todo.length;
  for (let i = 0; i < total; i += batchSize) {
    while (opts.isBusy?.() && !opts.signal?.aborted) await sleep(BUSY_POLL_MS);
    if (opts.signal?.aborted) {
      result.aborted = true;
      break;
    }
    const batch = todo.slice(i, i + batchSize);
    let vecs: Float32Array[];
    try {
      vecs = await client.embed(batch.map((b) => b.input), opts.signal);
    } catch (e) {
      if (opts.signal?.aborted) {
        result.aborted = true;
        break;
      }
      throw e;
    }
    batch.forEach((b, j) => store.upsert(b.key, b.hash, vecs[j]));
    result.embedded += batch.length;
    opts.onProgress?.(result.embedded, total);
  }
  return result;
}

// ---------------------------------------------------------------- rank fusion
export function reciprocalRankFusion(lists: string[][], k = 60): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((key, i) => scores.set(key, (scores.get(key) ?? 0) + 1 / (k + i + 1)));
  }
  return scores;
}

export function fuseTopK(lists: string[][], limit: number, k = 60): string[] {
  const scores = reciprocalRankFusion(lists, k);
  const best = new Map<string, number>();
  for (const list of lists) {
    list.forEach((key, i) => {
      if (i + 1 < (best.get(key) ?? Infinity)) best.set(key, i + 1);
    });
  }
  return [...scores.keys()]
    .sort((a, b) => scores.get(b)! - scores.get(a)! || best.get(a)! - best.get(b)! || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limit);
}
