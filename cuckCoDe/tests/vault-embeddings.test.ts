import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  EmbeddingClient, EmbeddingStore, GENERIC_EMBED_PROFILE, embedQuery, fuseTopK, reciprocalRankFusion, storeName, syncStore, textHash,
  type EmbedModelProfile,
} from '../src/main/vault/embeddings';

const DIM = 64;
/** Deterministic hashed bag-of-words vector (NOT normalised: the client must normalise). */
function bow(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const w of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    let h = 0;
    for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % DIM] += 1;
  }
  return v;
}

let server: http.Server;
let url = '';
let calls: string[][] = [];
let mode: 'ok' | 'http500' | 'badjson' | 'short' | 'baddim' | 'slow' | 'shuffle' = 'ok';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200).end('ok'); return; }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const input = (JSON.parse(body) as { input: string[] }).input;
      calls.push(input);
      if (mode === 'http500') { res.writeHead(500).end('boom'); return; }
      if (mode === 'badjson') { res.writeHead(200).end('{not json'); return; }
      if (mode === 'slow') return; // never answers
      let data = input.map((t, index) => ({ index, embedding: bow(t) }));
      if (mode === 'short') data = data.slice(1);
      if (mode === 'baddim') data = data.map((d, i) => (i === 1 ? { ...d, embedding: [1, 2, 3] } : d));
      if (mode === 'shuffle') data = [...data].reverse();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => { calls = []; mode = 'ok'; });

const client = () => new EmbeddingClient(url, { timeoutMs: 2000 });
const norm = (v: Float32Array) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

describe('EmbeddingClient', () => {
  it('normalises vectors and keeps order by index', async () => {
    mode = 'shuffle';
    const out = await client().embed(['alpha beta', 'gamma', 'delta delta delta']);
    expect(out).toHaveLength(3);
    for (const v of out) expect(norm(v)).toBeCloseTo(1, 5);
    const ref = Float32Array.from(bow('gamma'));
    expect(out[1][ref.findIndex((x) => x > 0)]).toBeCloseTo(1, 5);
  });
  it('rejects non-loopback URLs', () => {
    expect(() => new EmbeddingClient('http://example.com:8091', { timeoutMs: 1000 })).toThrow(/loopback/);
  });
  it('errors on HTTP != 200, malformed JSON, count and dimension mismatch', async () => {
    mode = 'http500';
    await expect(client().embed(['a'])).rejects.toThrow(/HTTP 500/);
    mode = 'badjson';
    await expect(client().embed(['a'])).rejects.toThrow(/malformed JSON/);
    mode = 'short';
    await expect(client().embed(['a', 'b'])).rejects.toThrow(/count mismatch/);
    mode = 'baddim';
    await expect(client().embed(['a', 'b'])).rejects.toThrow(/dimension mismatch/);
  });
  it('times out', async () => {
    mode = 'slow';
    await expect(new EmbeddingClient(url, { timeoutMs: 150 }).embed(['a'])).rejects.toThrow(/timed out/);
  });
  it('health true on 200, false when unreachable', async () => {
    expect(await client().health()).toBe(true);
    expect(await new EmbeddingClient('http://127.0.0.1:1', { timeoutMs: 500 }).health()).toBe(false);
  });
  it('embedQuery applies the query prefix', async () => {
    const profile: EmbedModelProfile = { ...GENERIC_EMBED_PROFILE, queryPrefix: 'query: ' };
    const v = await embedQuery(client(), profile, 'hello');
    expect(calls[0]).toEqual(['query: hello']);
    expect(norm(v)).toBeCloseTo(1, 5);
  });
});

function unit(...xs: number[]): Float32Array {
  const v = Float32Array.from(xs);
  const n = norm(v);
  return v.map((x) => x / n);
}

describe('EmbeddingStore', () => {
  it('upsert/has/remove/keys and dimension guard', () => {
    const s = new EmbeddingStore('m');
    expect(s.dim).toBe(0);
    s.upsert('a', 'h1', unit(1, 0));
    s.upsert('b', 'h2', unit(0, 1));
    s.upsert('c', 'h3', unit(1, 1));
    expect(s.size).toBe(3);
    expect(s.dim).toBe(2);
    expect(s.has('a', 'h1')).toBe(true);
    expect(s.has('a', 'zz')).toBe(false);
    expect(() => s.upsert('x', 'h', unit(1, 0, 0))).toThrow(/dimension/);
    s.upsert('a', 'h1b', unit(1, 0));
    expect(s.size).toBe(3);
    expect(s.remove('a')).toBe(true);
    expect(s.remove('a')).toBe(false);
    expect(s.keys().sort()).toEqual(['b', 'c']);
    expect(s.topK(unit(0, 1), 1)[0].key).toBe('b'); // swap-with-last kept rows consistent
    expect(s.topK(unit(1, 1), 1)[0].key).toBe('c');
  });
  it('topK orders by cosine and honours filter and k', () => {
    const s = new EmbeddingStore('m');
    s.upsert('x', 'h', unit(1, 0));
    s.upsert('y', 'h', unit(1, 1));
    s.upsert('z', 'h', unit(0, 1));
    const q = unit(1, 0.2);
    expect(s.topK(q, 3).map((r) => r.key)).toEqual(['x', 'y', 'z']);
    expect(s.topK(q, 3)[0].score).toBeGreaterThan(s.topK(q, 3)[1].score);
    expect(s.topK(q, 1)).toHaveLength(1);
    expect(s.topK(q, 3, (k) => k !== 'x').map((r) => r.key)).toEqual(['y', 'z']);
    expect(s.topK(unit(1, 0, 0), 3)).toEqual([]); // wrong dim
  });
  describe('persistence', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embstore-')); });
    afterAll(() => undefined);

    it('round-trips', async () => {
      const s = new EmbeddingStore('m1');
      for (let i = 0; i < 40; i++) s.upsert(`k${i}`, `h${i}`, unit(i + 1, 1, 2));
      s.remove('k3');
      await s.save(dir, 'n');
      const l = await EmbeddingStore.load(dir, 'n', 'm1');
      expect(l.size).toBe(39);
      expect(l.dim).toBe(3);
      expect(l.has('k5', 'h5')).toBe(true);
      expect(l.topK(unit(40, 1, 2), 1)[0].key).toBe(s.topK(unit(40, 1, 2), 1)[0].key);
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    it('returns an empty store for missing, corrupt, mismatched files', async () => {
      expect((await EmbeddingStore.load(dir, 'nope', 'm1')).size).toBe(0);
      const s = new EmbeddingStore('m1');
      s.upsert('a', 'h', unit(1, 2));
      s.upsert('b', 'h', unit(2, 1));
      await s.save(dir, 'n');
      expect((await EmbeddingStore.load(dir, 'n', 'other-model')).size).toBe(0);
      const bin = path.join(dir, 'n.bin');
      const good = fs.readFileSync(bin);
      fs.writeFileSync(bin, good.subarray(0, good.length - 4));
      expect((await EmbeddingStore.load(dir, 'n', 'm1')).size).toBe(0);
      fs.writeFileSync(bin, good);
      expect((await EmbeddingStore.load(dir, 'n', 'm1')).size).toBe(2);
      fs.writeFileSync(path.join(dir, 'n.json'), '{garbage');
      expect((await EmbeddingStore.load(dir, 'n', 'm1')).size).toBe(0);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });
  it('storeName is sha1(root|model)', () => {
    expect(storeName('/v', 'm')).toBe(textHash('/v|m'));
    expect(textHash('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
  });
});

describe('syncStore', () => {
  const secs = (n: number, tag = '') => Array.from({ length: n }, (_, i) => ({ key: `s${i}`, text: `section ${i} ${tag} words` }));

  it('embeds only missing/changed, removes stale, respects batchSize', async () => {
    const store = new EmbeddingStore('generic');
    const progress: number[] = [];
    let r = await syncStore(store, secs(5), client(), GENERIC_EMBED_PROFILE, { batchSize: 2, onProgress: (d) => progress.push(d) });
    expect(r).toEqual({ embedded: 5, removed: 0, skipped: 0, aborted: false });
    expect(calls.map((c) => c.length)).toEqual([2, 2, 1]);
    expect(progress).toEqual([2, 4, 5]);
    calls = [];
    const next = secs(5);
    next[1] = { key: 's1', text: 'changed text' };
    next.splice(4, 1); // s4 gone
    r = await syncStore(store, next, client(), GENERIC_EMBED_PROFILE);
    expect(r).toEqual({ embedded: 1, removed: 1, skipped: 3, aborted: false });
    expect(calls).toEqual([['changed text']]);
    expect(store.size).toBe(4);
  });
  it('applies docPrefix and clips to maxChars', async () => {
    const profile: EmbedModelProfile = { ...GENERIC_EMBED_PROFILE, docPrefix: 'doc: ', maxChars: 5 };
    const store = new EmbeddingStore('generic');
    await syncStore(store, [{ key: 'a', text: '0123456789' }], client(), profile);
    expect(calls[0]).toEqual(['doc: 01234']);
    expect(store.has('a', textHash('doc: 01234'))).toBe(true);
  });
  it('pauses while busy and resumes', async () => {
    const store = new EmbeddingStore('generic');
    let busy = 3;
    const sleeps: number[] = [];
    await syncStore(store, secs(2), client(), GENERIC_EMBED_PROFILE, {
      batchSize: 1,
      isBusy: () => busy > 0,
      sleep: async (ms) => { sleeps.push(ms); busy--; expect(calls).toHaveLength(0); },
    });
    expect(sleeps).toEqual([500, 500, 500]);
    expect(store.size).toBe(2);
  });
  it('abort keeps partial progress', async () => {
    const store = new EmbeddingStore('generic');
    const ac = new AbortController();
    const r = await syncStore(store, secs(6), client(), GENERIC_EMBED_PROFILE, {
      batchSize: 2, signal: ac.signal, onProgress: (d) => { if (d >= 4) ac.abort(); },
    });
    expect(r.aborted).toBe(true);
    expect(r.embedded).toBe(4);
    expect(store.size).toBe(4);
  });
  it('abort while busy exits without embedding', async () => {
    const store = new EmbeddingStore('generic');
    const ac = new AbortController();
    const r = await syncStore(store, secs(2), client(), GENERIC_EMBED_PROFILE, {
      signal: ac.signal, isBusy: () => true, sleep: async () => ac.abort(),
    });
    expect(r.aborted).toBe(true);
    expect(store.size).toBe(0);
  });
  it('semantic retrieval over the fake model works end to end', async () => {
    const store = new EmbeddingStore('generic');
    await syncStore(store, [
      { key: 'a', text: 'database migration schema' },
      { key: 'b', text: 'css flexbox layout' },
    ], client(), GENERIC_EMBED_PROFILE);
    const q = await embedQuery(client(), GENERIC_EMBED_PROFILE, 'schema migration');
    expect(store.topK(q, 2)[0].key).toBe('a');
  });
});

describe('rank fusion', () => {
  it('RRF math (hand computed, k=60)', () => {
    const m = reciprocalRankFusion([['a', 'b', 'c'], ['b', 'a', 'd']]);
    expect(m.get('a')).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(m.get('b')).toBeCloseTo(1 / 62 + 1 / 61, 12);
    expect(m.get('c')).toBeCloseTo(1 / 63, 12);
    expect(m.get('d')).toBeCloseTo(1 / 63, 12);
    expect(reciprocalRankFusion([['x', 'y']], 1).get('y')).toBeCloseTo(1 / 3, 12);
  });
  it('fuseTopK sorts by fused score, ties by best rank then key, and limits', () => {
    // a,b tie on score; both best rank 1 -> key order. c,d tie on score; best rank 3 both -> key order
    expect(fuseTopK([['a', 'b', 'c'], ['b', 'a', 'd']], 10)).toEqual(['a', 'b', 'c', 'd']);
    expect(fuseTopK([['b', 'x'], ['a', 'x']], 10)).toEqual(['x', 'a', 'b']);
    // tie on score with different best rank: p (rank1 + none) vs q... construct: p=[1st in L1], q=[1st in L2]; r=[2nd L1 + 2nd L2]? scores differ; check best-rank tie-break
    expect(fuseTopK([['m', 'n'], ['o', 'm']], 2)).toEqual(['m', 'o']);
    expect(fuseTopK([], 5)).toEqual([]);
  });
  it('tie on score broken by best single rank, then key', () => {
    // k=0 -> exact arithmetic: z=1/1, z2=1/1, a=1/2+1/2 -> all score 1; best rank decides (z,z2 rank 1 before a rank 2), then key
    expect(fuseTopK([['z', 'a'], ['z2', 'a']], 3, 0)).toEqual(['z', 'z2', 'a']);
  });
});
