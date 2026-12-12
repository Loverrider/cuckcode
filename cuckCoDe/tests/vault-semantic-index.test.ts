// SemanticIndex + VaultService integration with a fake HTTP embedding server and a fake EmbedServer (no llama-server, no model).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmbedServerOptions, EmbedServerStatus } from '../src/main/services/embed-server';
import { DEFAULT_EMBED_MODEL, embedProfileFor, type SemanticProfile } from '../src/main/vault/embed-profiles';
import { EmbeddingStore, storeName } from '../src/main/vault/embeddings';
import { VaultIndex } from '../src/main/vault/indexer';
import { SemanticIndex, type EmbedServerHandle, type SemanticIndexOptions } from '../src/main/vault/semantic-index';
import { semanticSections } from '../src/main/vault/semantic-sections';
import type { VaultServiceOptions } from '../src/main/vault/vault-service';
import type { Settings, VaultSemanticStatus } from '../src/shared/types';
import { makeTempDir, removeDir } from './helpers/harness';
import { createFixtureVault, makeVaultService, type FixtureVault } from './helpers/vault-fixture';

// ---------------------------------------------------------------- fake embedding model: 3 concepts (car, cooking, bias)
const CAR = ['auto', 'automobile', 'automobili', 'vettura', 'macchina'];
const COOK = ['pasta', 'ricetta', 'cucina', 'cucinare'];
function embedText(text: string): number[] {
  const words = text.toLowerCase().split(/[^a-zàèéìòù0-9]+/).filter(Boolean);
  return [words.filter((w) => CAR.includes(w)).length, words.filter((w) => COOK.includes(w)).length, 0.02];
}

let httpServer: http.Server;
let baseUrl = '';
let calls: string[][] = [];
let mode: 'ok' | 'slow' = 'ok';

beforeAll(async () => {
  httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200).end('ok'); return; }
      const input = (JSON.parse(body) as { input: string[] }).input;
      calls.push(input);
      if (mode === 'slow') return;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: embedText(t) })) }));
    });
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((r) => httpServer.close(() => r()));
});
beforeEach(() => { calls = []; mode = 'ok'; });

// ---------------------------------------------------------------- fakes
class FakeServer implements EmbedServerHandle {
  starts = 0;
  stops = 0;
  pid: number | undefined = 4242;
  baseUrl = baseUrl;
  result: EmbedServerStatus = { state: 'ready', baseUrl };
  constructor(readonly opts: EmbedServerOptions) {}
  async start(): Promise<EmbedServerStatus> { this.starts++; return this.result; }
  async stop(): Promise<void> { this.stops++; }
}

const EXTRA: Record<string, string> = {
  'Veicoli/Automobile Elettrica.md': '# Automobile Elettrica\nL’automobile con batteria agli ioni di litio si ricarica alla colonnina. Ogni auto elettrica è silenziosa.\n',
  'Cucina/Ricetta Pasta.md': '# Ricetta Pasta\nLa pasta si cucina in acqua salata, ricetta classica.\n',
  'Misc/Garage.md': '# Garage\nUna macchina e pasta pasta pasta pasta ricetta ricetta ricetta.\n',
  '_cuckCoDe/Fixes/Nota Interna.md': '# Nota Interna\nSEGRETO-INTERNO macchina riparata.\n',
};
const CAR_NOTE = 'Veicoli/Automobile Elettrica.md';

const fixtures: FixtureVault[] = [];
const dirs: string[] = [];
const toDispose: SemanticIndex[] = [];
afterEach(async () => {
  await Promise.all(toDispose.splice(0).map((s) => s.dispose()));
  fixtures.splice(0).forEach((f) => f.cleanup());
  dirs.splice(0).forEach(removeDir);
});

function newVault(extra: Record<string, string> = EXTRA): FixtureVault {
  const fx = createFixtureVault(extra);
  fixtures.push(fx);
  return fx;
}
function newDir(): string {
  const d = makeTempDir('cuck-sem');
  dirs.push(d);
  return d;
}

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const QWEN = 'C:\\fake\\QWEN4';
// The lifecycle tests pin EmbeddingGemma: its prompts are non-empty on both sides, so the prefix checks stay strict.
const GEMMA = 'embeddinggemma-300M-Q8_0.gguf';
const floor = (minCosine: number) => (file: string): SemanticProfile | null => {
  const p = embedProfileFor(file);
  return p ? { ...p, minCosine } : null;
};

function make(over: Partial<SemanticIndexOptions> = {}, settings: Partial<Pick<Settings, 'vaultSemantic' | 'vaultEmbedModel'>> = {}, storeDir = newDir()) {
  const cfg = { vaultSemantic: true, vaultEmbedModel: GEMMA, ...settings };
  const state = { busy: false };
  const statuses: VaultSemanticStatus[] = [];
  const servers: FakeServer[] = [];
  const logs: string[] = [];
  const si = new SemanticIndex({
    getSettings: () => cfg,
    qwenRoot: () => QWEN,
    storeDir,
    isBusy: () => state.busy,
    onStatus: (s) => statuses.push(s),
    isPortBusy: async () => false,
    createServer: (o) => { const s = new FakeServer(o); servers.push(s); return s; },
    sleep: () => new Promise((r) => setTimeout(r, 5)),
    log: (l) => logs.push(l),
    resyncDebounceMs: 30,
    queryTimeoutMs: 250,
    batchSize: 4,
    profileFor: floor(0.5),
    ...over,
  });
  toDispose.push(si);
  return { si, cfg, state, statuses, servers, logs, storeDir };
}

// ---------------------------------------------------------------- SemanticIndex
describe('SemanticIndex lifecycle and status', () => {
  it('the default model is a registered profile with a calibrated relevance floor (never 0 = everything passes)', () => {
    const p = embedProfileFor(DEFAULT_EMBED_MODEL);
    expect(p).not.toBeNull();
    expect(p!.minCosine).toBeGreaterThan(0);
    expect(embedProfileFor(GEMMA)!.minCosine).toBeGreaterThan(0);
  });

  it('starts the managed server with the model + exe under the QWEN4 root, indexes, reports starting -> indexing -> ready', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const { si, statuses, servers } = make();
    await si.attach(index);
    expect(servers).toHaveLength(1);
    expect(servers[0].opts).toMatchObject({ port: 8091, threads: 2 });
    expect(servers[0].opts.exePath).toBe(path.join(QWEN, 'llama.cpp', 'llama-server.exe'));
    expect(servers[0].opts.modelPath).toBe(path.join(QWEN, 'models', 'embed', GEMMA));
    expect(servers[0].opts.profile.pooling).toBe('mean');
    const expected = semanticSections(index).length;
    expect(statuses.map((s) => s.state)[0]).toBe('starting');
    expect(statuses.at(-1)?.state).toBe('ready');
    expect(statuses.every((s, i) => i === 0 || i === statuses.length - 1 || s.state === 'indexing')).toBe(true);
    expect(statuses[0]).toEqual({ state: 'starting', model: GEMMA });
    expect(statuses.some((s) => s.state === 'indexing' && s.total === expected && s.done === expected)).toBe(true);
    expect(si.getStatus()).toEqual({ state: 'ready', model: GEMMA, sections: expected });
    // _cuckCoDe/ is never embedded; documents carry the model's docPrefix and `${title} — ${heading}` header
    const texts = calls.flat();
    expect(texts).toHaveLength(expected);
    expect(texts.some((t) => t.includes('SEGRETO-INTERNO'))).toBe(false);
    expect(texts.every((t) => t.startsWith('title: none | text: '))).toBe(true);
    expect(texts.some((t) => t.includes('Automobile Elettrica — Automobile Elettrica\n'))).toBe(true);
  });

  it('semanticHits returns the relevant section, queries with the model prefix, and applies the minCosine floor', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const { si } = make();
    expect(await si.semanticHits('vettura')).toEqual([]); // not attached yet
    await si.attach(index);
    calls = [];
    const hits = await si.semanticHits('vettura');
    expect(calls).toEqual([['task: search result | query: vettura']]);
    const ids = hits.map((h) => h.sectionId);
    expect(ids).toContain(index.notes.get(CAR_NOTE)!.sections[0].id);
    // Garage (1 car word + 7 cooking words, cosine ~0.14) and every unrelated note (cosine ~0.02) are under the 0.5 floor
    expect(ids.some((i) => i.startsWith('Misc/Garage.md'))).toBe(false);
    expect(hits.every((h) => h.cosine >= 0.5)).toBe(true);
    // same query without a floor: the weak sections come back (proves the floor, not the data, removed them)
    const open = make({ profileFor: floor(0) });
    await open.si.attach(index);
    const all = await open.si.semanticHits('vettura');
    expect(all.length).toBeGreaterThan(hits.length);
    expect(all.some((h) => h.sectionId.startsWith('Misc/Garage.md'))).toBe(true);
  });

  it('a slow embedding server never delays a turn beyond the query timeout: [] and one log line', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const { si, logs } = make({ queryTimeoutMs: 200 });
    await si.attach(index);
    mode = 'slow';
    const t0 = Date.now();
    const hits = await si.semanticHits('vettura');
    const ms = Date.now() - t0;
    expect(hits).toEqual([]);
    expect(ms).toBeGreaterThanOrEqual(150);
    expect(ms).toBeLessThan(1000);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/timed out.*solo BM25/);
  });

  it('does not embed while the agent is busy and resumes when it is idle', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const { si, state } = make();
    state.busy = true;
    void si.attach(index);
    await until(() => si.getStatus().state === 'indexing');
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toHaveLength(0);
    expect(si.getStatus().state).toBe('indexing');
    expect(await si.semanticHits('vettura')).toEqual([]); // not ready: BM25 only
    state.busy = false;
    await si.settled();
    expect(calls.length).toBeGreaterThan(0);
    expect(si.getStatus().state).toBe('ready');
  });

  it('after a file change only that note’s sections are embedded again (debounced)', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const { si } = make();
    await si.attach(index);
    calls = [];
    fx.write(CAR_NOTE, '# Automobile Elettrica\nUna vettura nuova, l’auto con motore elettrico.\n\n## Ricarica\nLa macchina si ricarica di notte.\n');
    await index.updateFile(CAR_NOTE);
    si.noteChanged();
    si.noteChanged(); // debounced: one re-sync
    expect(calls).toHaveLength(0);
    await until(() => calls.length > 0);
    await si.settled();
    const texts = calls.flat();
    expect(texts).toHaveLength(index.notes.get(CAR_NOTE)!.sections.length);
    expect(texts.every((t) => t.includes('Automobile Elettrica'))).toBe(true);
    expect(si.getStatus().state).toBe('ready');
    // an unrelated re-sync with nothing changed embeds nothing
    calls = [];
    si.noteChanged();
    await new Promise((r) => setTimeout(r, 120));
    await si.settled();
    expect(calls).toHaveLength(0);
  });

  it('saves the store and reuses it after a restart (no re-embedding)', async () => {
    const fx = newVault();
    const index = await VaultIndex.build(fx.root);
    const storeDir = newDir();
    const first = make({}, {}, storeDir);
    await first.si.attach(index);
    const embedded = calls.flat().length;
    expect(embedded).toBeGreaterThan(5);
    const profile = embedProfileFor(GEMMA)!;
    const name = storeName(fs.realpathSync.native(fx.root), profile.id);
    expect(fs.existsSync(path.join(storeDir, `${name}.json`))).toBe(true);
    expect((await EmbeddingStore.load(storeDir, name, profile.id)).size).toBe(semanticSections(index).length);
    await first.si.dispose();

    calls = [];
    const second = make({}, {}, storeDir);
    await second.si.attach(index);
    expect(calls).toHaveLength(0);
    expect(second.si.getStatus()).toMatchObject({ state: 'ready', sections: semanticSections(index).length });
    expect((await second.si.semanticHits('vettura')).length).toBeGreaterThan(0);
  });

  it('stops the server on setting off, vault change and dispose (and a new vault gets its own server + store)', async () => {
    const fxA = newVault();
    const fxB = newVault({ 'Solo/Nota.md': '# Nota\nuna automobile\n' });
    const [a, b] = [await VaultIndex.build(fxA.root), await VaultIndex.build(fxB.root)];
    const { si, cfg, servers } = make();
    await si.attach(a);
    expect(servers).toHaveLength(1);
    expect(servers[0].stops).toBe(0);

    await si.attach(b); // vault change
    expect(servers[0].stops).toBe(1);
    expect(servers).toHaveLength(2);
    expect(si.getStatus().state).toBe('ready');

    cfg.vaultSemantic = false; // setting off
    await si.onSettingsChanged();
    expect(servers[1].stops).toBe(1);
    expect(si.getStatus()).toEqual({ state: 'off' });
    expect(await si.semanticHits('vettura')).toEqual([]);

    cfg.vaultSemantic = true;
    await si.onSettingsChanged();
    expect(servers).toHaveLength(3);
    await si.dispose(); // app quit
    expect(servers[2].stops).toBe(1);
    expect(si.getStatus().state).toBe('off');
  });

  it('with the setting off nothing is started', async () => {
    const index = await VaultIndex.build(newVault().root);
    const { si, servers, statuses } = make({}, { vaultSemantic: false });
    await si.attach(index);
    expect(servers).toHaveLength(0);
    expect(statuses).toEqual([]);
    expect(si.getStatus()).toEqual({ state: 'off' });
  });

  it('a process already listening on the port is never used: failed with a clear reason, no server spawned', async () => {
    const index = await VaultIndex.build(newVault().root);
    const { si, servers } = make({ isPortBusy: async () => true });
    await si.attach(index);
    expect(servers).toHaveLength(0);
    expect(si.getStatus().state).toBe('unavailable');
    expect(si.getStatus().reason).toMatch(/porta 8091.*altro processo/);
    expect(calls).toHaveLength(0);
    expect(await si.semanticHits('vettura')).toEqual([]);
  });

  it('the default port probe sees a real foreign listener (and a free port is not busy)', async () => {
    const index = await VaultIndex.build(newVault().root);
    const foreign = net.createServer((sock) => sock.end());
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', r));
    const port = (foreign.address() as AddressInfo).port;
    try {
      const busy = make({ isPortBusy: undefined, port });
      await busy.si.attach(index);
      expect(busy.servers).toHaveLength(0);
      expect(busy.si.getStatus().reason).toBe(`la porta ${port} è occupata da un altro processo`);
    } finally {
      await new Promise<void>((r) => foreign.close(() => r()));
    }
    const free = make({ isPortBusy: undefined, port });
    await free.si.attach(index);
    expect(free.servers).toHaveLength(1);
    expect(free.si.getStatus().state).toBe('ready');
  });

  it('a "ready" server without a live child of ours (foreign answerer) is rejected and stopped', async () => {
    const index = await VaultIndex.build(newVault().root);
    const { si, servers } = make({
      createServer: (o) => { const s = new FakeServer(o); s.pid = undefined; servers.push(s); return s; },
    });
    await si.attach(index);
    expect(si.getStatus().state).toBe('unavailable');
    expect(si.getStatus().reason).toMatch(/non avviato da cuckCoDe/);
    expect(servers[0].stops).toBe(1);
    expect(calls).toHaveLength(0);
  });

  it('server start failures, unknown models and a missing QWEN4 root are reported, never thrown', async () => {
    const index = await VaultIndex.build(newVault().root);
    const failing = make({
      createServer: (o) => { const s = new FakeServer(o); s.result = { state: 'unavailable', reason: 'llama-server not found: x' }; return s; },
    });
    await failing.si.attach(index);
    expect(failing.si.getStatus()).toMatchObject({ state: 'unavailable', reason: 'llama-server not found: x' });

    const unknown = make({}, { vaultEmbedModel: 'mystery.gguf' });
    await unknown.si.attach(index);
    expect(unknown.servers).toHaveLength(0);
    expect(unknown.si.getStatus()).toEqual({ state: 'unavailable', reason: 'modello non riconosciuto: mystery.gguf' });

    const noRoot = make({ qwenRoot: () => null });
    await noRoot.si.attach(index);
    expect(noRoot.servers).toHaveLength(0);
    expect(noRoot.si.getStatus().state).toBe('unavailable');
  });
});

// ---------------------------------------------------------------- VaultService integration
describe('VaultService hybrid retrieval', () => {
  function host(over: Partial<SemanticIndexOptions> = {}) {
    const servers: FakeServer[] = [];
    const semantic: NonNullable<VaultServiceOptions['semantic']> = {
      qwenRoot: () => QWEN,
      storeDir: newDir(),
      isBusy: () => false,
      isPortBusy: async () => false,
      createServer: (o) => { const s = new FakeServer(o); servers.push(s); return s; },
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      log: () => undefined,
      resyncDebounceMs: 30,
      queryTimeoutMs: 250,
      profileFor: floor(0.5),
      ...over,
    };
    return { semantic, servers };
  }

  it('setting off (default): byte-for-byte the BM25 path, and the embedding host is never touched', async () => {
    const fx = newVault();
    const plain = await makeVaultService(fx.root, {}, undefined, {});
    const { semantic, servers } = host();
    const off = await makeVaultService(fx.root, { vaultSemantic: false }, undefined, { semantic });
    await off.vault.semanticSettled();
    expect(servers).toHaveLength(0);
    expect(calls).toHaveLength(0);
    for (const q of ['vettura', 'contrasto colori', 'token jwt refresh']) {
      expect(await off.vault.searchHybrid(q)).toEqual(plain.vault.search(q));
      expect(off.vault.search(q)).toEqual(plain.vault.search(q));
      expect(await off.vault.toolSearch(q)).toBe(await plain.vault.toolSearch(q));
      const a = await off.vault.prepareTurn({ prompt: q, modifyingCode: false });
      const b = await plain.vault.prepareTurn({ prompt: q, modifyingCode: false });
      expect(a!.text).toBe(b!.text);
    }
    expect(off.vault.getInfo().semantic).toEqual({ state: 'off' });
    expect(off.events.some((e) => e.type === 'semantic')).toBe(false);
  });

  it('setting on: vault_search and the turn injection find the note BM25 misses, tagged `semantica`', async () => {
    const fx = newVault();
    const { semantic, servers } = host();
    const { vault, events, settings } = await makeVaultService(fx.root, { vaultSemantic: true }, undefined, { semantic });
    await vault.semanticSettled();
    expect(servers).toHaveLength(1);
    expect(vault.getInfo().semantic).toMatchObject({ state: 'ready', model: DEFAULT_EMBED_MODEL });
    const states = events.filter((e) => e.type === 'semantic').map((e) => (e as { status: VaultSemanticStatus }).status.state);
    expect(states[0]).toBe('starting');
    expect(states.at(-1)).toBe('ready');

    expect(vault.search('vettura')).toEqual([]); // plain BM25: no shared word
    const hits = await vault.searchHybrid('vettura');
    expect(hits.map((h) => h.path)).toEqual([CAR_NOTE]);
    expect(await vault.toolSearch('vettura')).toContain(CAR_NOTE);

    const turn = await vault.prepareTurn({ prompt: 'vettura', modifyingCode: false });
    const inj = turn!.context.injections.find((i) => i.path === CAR_NOTE);
    expect(inj).toBeDefined();
    expect(inj!.reason).toContain('semantica');
    expect(turn!.text).toContain('Automobile Elettrica');

    // switching the setting off returns to plain BM25 and stops the server
    settings.vaultSemantic = false;
    vault.onSettingsChanged();
    await vault.semanticSettled();
    expect(servers[0].stops).toBe(1);
    expect(vault.getInfo().semantic).toEqual({ state: 'off' });
    expect(await vault.searchHybrid('vettura')).toEqual([]);
  });

  it('a file change seen by the watcher triggers the incremental re-sync; _cuckCoDe/ writes embed nothing', async () => {
    const fx = newVault();
    const { semantic } = host();
    const { vault } = await makeVaultService(fx.root, { vaultSemantic: true }, undefined, { semantic });
    await vault.semanticSettled();
    calls = [];
    const pending = (vault as unknown as { pending: Set<string> }).pending;
    fx.write('_cuckCoDe/Fixes/Altra.md', '# Altra\nauto auto\n');
    pending.add('_cuckCoDe/Fixes/Altra.md');
    await vault.flushPending();
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toHaveLength(0);

    fx.write('Veicoli/Nuova.md', '# Nuova\nUna vettura sportiva con motore elettrico.\n');
    pending.add('Veicoli/Nuova.md');
    await vault.flushPending();
    await until(() => calls.length > 0);
    await vault.semanticSettled();
    expect(calls.flat()).toHaveLength(1);
    expect(calls.flat()[0]).toContain('Nuova');
    expect((await vault.searchHybrid('vettura')).map((h) => h.path)).toContain('Veicoli/Nuova.md');
  });

  it('dispose stops the embedding server', async () => {
    const fx = newVault();
    const { semantic, servers } = host();
    const { vault } = await makeVaultService(fx.root, { vaultSemantic: true }, undefined, { semantic });
    await vault.semanticSettled();
    vault.dispose();
    await until(() => servers[0].stops === 1);
    expect(servers[0].stops).toBe(1);
  });
});
