// Offline retrieval benchmark for the vault: BM25 (the app's ranker) vs local embeddings vs RRF hybrid.
// Bundled and run by scripts/eval/run-vault-retrieval.mjs. Read-only on the vault; the vector store is cached
// in --cache so a second run with the same model only embeds changed sections.
// Queries file: [{ "query": string, "target": "<vault-relative note path>", "kind": string }].
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EmbedServer } from '../../src/main/services/embed-server';
import { VaultIndex } from '../../src/main/vault/indexer';
import { rankSections } from '../../src/main/vault/ranker';
import { detectTurnAreas } from '../../src/main/vault/areas';
import {
  EmbeddingClient,
  EmbeddingStore,
  embedQuery,
  fuseTopK,
  storeName,
  syncStore,
  type EmbedModelProfile,
} from '../../src/main/vault/embeddings';

// Prompt formats from the model cards (EmbeddingGemma: task prompts + mean pooling; Qwen3-Embedding: last-token
// pooling + instruction on the query side only).
const PROFILES: Record<string, EmbedModelProfile> = {
  gemma: {
    id: 'embeddinggemma-300M-Q8_0',
    pooling: 'mean',
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: none | text: ',
    maxChars: 2000,
  },
  qwen: {
    id: 'Qwen3-Embedding-0.6B-Q8_0',
    pooling: 'last',
    queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ',
    docPrefix: '',
    maxChars: 2000,
  },
};

interface Query {
  query: string;
  target: string;
  kind: string;
}

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i !== -1 ? process.argv[i + 1] : fallback;
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

function uniqueNotes(sectionIds: readonly string[], limit: number): string[] {
  const out: string[] = [];
  for (const id of sectionIds) {
    const note = id.split('#')[0];
    if (!out.includes(note)) out.push(note);
    if (out.length >= limit) break;
  }
  return out;
}

function workingSetMb(pid: number | undefined): number | null {
  if (!pid) return null;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' });
    return Math.round(Number(out.trim()) / 1048576);
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const vault = path.resolve(arg('vault'));
  const queries: Query[] = JSON.parse(fs.readFileSync(arg('queries'), 'utf8'));
  const profileName = arg('profile');
  const profile = PROFILES[profileName];
  if (!profile) throw new Error(`unknown --profile ${profileName} (gemma|qwen)`);
  const modelPath = path.resolve(arg('model'));
  const exePath = path.resolve(arg('exe'));
  const cacheDir = path.resolve(arg('cache'));
  const threads = Number(arg('threads', '6'));
  const port = Number(arg('port', '8091'));
  const outFile = path.resolve(arg('out'));

  const t0 = Date.now();
  const index = await VaultIndex.build(vault);
  const sections: { key: string; text: string }[] = [];
  for (const note of index.notes.values()) {
    if (note.path.startsWith('_cuckCoDe/')) continue;
    for (const s of note.sections) {
      const head = s.heading ? `${note.title} — ${s.heading}` : note.title;
      sections.push({ key: s.id, text: `${head}\n${s.text}` });
    }
  }
  console.log(`index: ${index.notes.size} notes, ${sections.length} sections in ${Date.now() - t0} ms`);

  const server = new EmbedServer({ exePath, modelPath, profile, port, threads, startTimeoutMs: 120_000 });
  const st = await server.start();
  if (st.state !== 'ready' || !st.baseUrl) throw new Error(`embedding server not ready: ${JSON.stringify(st)}`);
  try {
    const client = new EmbeddingClient(st.baseUrl, { timeoutMs: 300_000 });
    const name = storeName(fs.realpathSync(vault), profile.id);
    const store = await EmbeddingStore.load(cacheDir, name, profile.id);
    const tEmb = Date.now();
    let lastLog = 0;
    const sync = await syncStore(store, sections, client, profile, {
      batchSize: 8,
      onProgress: (done, total) => {
        if (Date.now() - lastLog > 15_000) {
          lastLog = Date.now();
          console.log(`  embedding ${done}/${total}`);
        }
      },
    });
    const embedMs = Date.now() - tEmb;
    fs.mkdirSync(cacheDir, { recursive: true });
    await store.save(cacheDir, name);
    const rssMb = workingSetMb(server.pid);
    console.log(`embedded ${sync.embedded}, removed ${sync.removed}, skipped ${sync.skipped} in ${embedMs} ms; server RSS ${rssMb ?? '?'} MB`);

    const K = 5;
    const rows: Record<string, unknown>[] = [];
    const tally: Record<string, { n: number; bm25: number; emb: number; hyb: number; mrrB: number; mrrE: number; mrrH: number }> = {};
    const queryMs: number[] = [];
    const cosStats: { targetCos: number; wrongCos: number[] }[] = [];
    for (const q of queries) {
      const areas = detectTurnAreas({ prompt: q.query });
      const ranked = rankSections(index, { query: q.query, areas, excludePrefixes: ['_cuckCoDe/'], limit: 120 });
      const bm25Ids = ranked.map((r) => r.section.id);
      const tq = Date.now();
      const qv = await embedQuery(client, profile, q.query);
      queryMs.push(Date.now() - tq);
      const embHits = store.topK(qv, 120);
      const embIds = embHits.map((h) => h.key);
      // Relevance-floor calibration: best cosine of the target note vs best cosine of the non-target notes in the top 5.
      const allHits = store.topK(qv, store.size);
      const targetCos = allHits.find((h) => h.key.split('#')[0] === q.target)?.score ?? 0;
      const wrongTop = uniqueNotes(embIds, 5).filter((n) => n !== q.target);
      const wrongCos = wrongTop.map((n) => embHits.find((h) => h.key.split('#')[0] === n)?.score ?? 0);
      cosStats.push({ targetCos, wrongCos });
      const hybIds = fuseTopK([bm25Ids, embIds], 120);
      const lists = { bm25: uniqueNotes(bm25Ids, 20), emb: uniqueNotes(embIds, 20), hyb: uniqueNotes(hybIds, 20) };
      const rank = (l: string[]): number => l.indexOf(q.target) + 1;
      const r = { bm25: rank(lists.bm25), emb: rank(lists.emb), hyb: rank(lists.hyb) };
      for (const key of ['tutte', q.kind]) {
        const t = (tally[key] ??= { n: 0, bm25: 0, emb: 0, hyb: 0, mrrB: 0, mrrE: 0, mrrH: 0 });
        t.n++;
        if (r.bm25 > 0 && r.bm25 <= K) t.bm25++;
        if (r.emb > 0 && r.emb <= K) t.emb++;
        if (r.hyb > 0 && r.hyb <= K) t.hyb++;
        t.mrrB += r.bm25 ? 1 / r.bm25 : 0;
        t.mrrE += r.emb ? 1 / r.emb : 0;
        t.mrrH += r.hyb ? 1 / r.hyb : 0;
      }
      rows.push({ query: q.query, kind: q.kind, target: q.target, rank: r, top3: { bm25: lists.bm25.slice(0, 3), emb: lists.emb.slice(0, 3), hyb: lists.hyb.slice(0, 3) } });
    }
    const summary = Object.fromEntries(
      Object.entries(tally).map(([k, t]) => [
        k,
        {
          n: t.n,
          recallAt5: { bm25: t.bm25 / t.n, emb: t.emb / t.n, hyb: t.hyb / t.n },
          mrrAt20: { bm25: t.mrrB / t.n, emb: t.mrrE / t.n, hyb: t.mrrH / t.n },
        },
      ]),
    );
    queryMs.sort((a, b) => a - b);
    // For each floor: share of targets kept vs share of wrong top-5 notes dropped.
    const floors = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6].map((t) => {
      const kept = cosStats.filter((c) => c.targetCos >= t).length / cosStats.length;
      const wrong = cosStats.flatMap((c) => c.wrongCos);
      const dropped = wrong.length ? wrong.filter((w) => w < t).length / wrong.length : 0;
      return { floor: t, targetsKept: kept, wrongDropped: dropped };
    });
    const report = {
      model: profile.id,
      threads,
      notes: index.notes.size,
      sections: sections.length,
      embedMs,
      embedded: sync.embedded,
      serverRssMb: rssMb,
      queryMsMedian: queryMs[Math.floor(queryMs.length / 2)],
      summary,
      floors,
      rows,
    };
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
    for (const [k, s] of Object.entries(summary)) {
      const f = (x: number): string => (x * 100).toFixed(0).padStart(3) + '%';
      console.log(`${k.padEnd(14)} n=${String(s.n).padStart(2)}  recall@5 bm25 ${f(s.recallAt5.bm25)}  emb ${f(s.recallAt5.emb)}  hyb ${f(s.recallAt5.hyb)}   MRR bm25 ${s.mrrAt20.bm25.toFixed(2)} emb ${s.mrrAt20.emb.toFixed(2)} hyb ${s.mrrAt20.hyb.toFixed(2)}`);
    }
    for (const f of floors) console.log(`floor ${f.floor.toFixed(2)}: targets kept ${(f.targetsKept * 100).toFixed(0)}%, wrong top-5 dropped ${(f.wrongDropped * 100).toFixed(0)}%`);
    console.log(`query embedding median ${report.queryMsMedian} ms; report: ${outFile}`);
  } finally {
    await server.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
