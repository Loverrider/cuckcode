// Semantic search, pure parts: settings, model profiles, status line, and RRF fusion inside the ranker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SettingsStore, validatePatch } from '../src/main/services/settings-store';
import { DEFAULT_EMBED_MODEL, EMBED_PROFILES, embedProfileFor, isEmbedModelFile } from '../src/main/vault/embed-profiles';
import { VaultIndex } from '../src/main/vault/indexer';
import { rankSections, type RankOptions } from '../src/main/vault/ranker';
import { semanticSections } from '../src/main/vault/semantic-sections';
import { formatSemanticStatus } from '../src/shared/vault-semantic';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';

// ---------------------------------------------------------------- settings
describe('semantic settings', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-settings-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('defaults: off, Qwen3-Embedding (the measured model that never lowered recall)', () => {
    expect(DEFAULT_SETTINGS.vaultSemantic).toBe(false);
    expect(DEFAULT_SETTINGS.vaultEmbedModel).toBe('Qwen3-Embedding-0.6B-Q8_0.gguf');
    const store = new SettingsStore(path.join(dir, 'a.json'));
    expect(store.get()).toMatchObject({ vaultSemantic: false, vaultEmbedModel: DEFAULT_EMBED_MODEL });
  });

  it('accepts the switch and a known model name, and persists them', () => {
    const file = path.join(dir, 'b.json');
    const store = new SettingsStore(file);
    store.update({ vaultSemantic: true, vaultEmbedModel: 'Qwen3-Embedding-0.6B-Q8_0.gguf' });
    const again = new SettingsStore(file).get();
    expect(again.vaultSemantic).toBe(true);
    expect(again.vaultEmbedModel).toBe('Qwen3-Embedding-0.6B-Q8_0.gguf');
  });

  it('rejects a model that is not a bare .gguf file name (no path, no "..", no stream)', () => {
    for (const bad of ['..\\evil.gguf', '../evil.gguf', 'C:\\models\\x.gguf', 'sub/x.gguf', 'model.bin', 'x.gguf:stream', '', 5, null]) {
      expect(() => validatePatch({ vaultEmbedModel: bad })).toThrow(/vaultEmbedModel/);
    }
    expect(() => validatePatch({ vaultEmbedModel: 'embeddinggemma-300M-Q8_0.gguf' })).not.toThrow();
  });

  it('a corrupt settings file falls back to the defaults and only a real true turns the switch on', () => {
    const file = path.join(dir, 'c.json');
    fs.writeFileSync(file, JSON.stringify({ vaultSemantic: 'yes', vaultEmbedModel: '..\\..\\evil.gguf' }));
    expect(new SettingsStore(file).get()).toMatchObject({ vaultSemantic: false, vaultEmbedModel: DEFAULT_EMBED_MODEL });
  });
});

describe('embedding profiles', () => {
  it('knows exactly the two models, with their pooling and prompt formats; unknown names are not guessed', () => {
    expect(Object.keys(EMBED_PROFILES).sort()).toEqual(['Qwen3-Embedding-0.6B-Q8_0.gguf', 'embeddinggemma-300M-Q8_0.gguf']);
    expect(embedProfileFor('embeddinggemma-300M-Q8_0.gguf')).toMatchObject({
      pooling: 'mean', queryPrefix: 'task: search result | query: ', docPrefix: 'title: none | text: ', maxChars: 2000, minCosine: 0.35,
    });
    expect(embedProfileFor('Qwen3-Embedding-0.6B-Q8_0.gguf')).toMatchObject({ pooling: 'last', docPrefix: '', maxChars: 2000, minCosine: 0.4 });
    expect(embedProfileFor('Qwen3-Embedding-0.6B-Q8_0.gguf')?.queryPrefix).toMatch(/^Instruct: .*\nQuery: $/s);
    expect(embedProfileFor('mystery.gguf')).toBeNull();
    expect(embedProfileFor('__proto__')).toBeNull();
    expect(embedProfileFor('constructor')).toBeNull();
    expect(isEmbedModelFile('mystery.gguf')).toBe(true);
  });
});

describe('formatSemanticStatus', () => {
  it('renders every state of the Vault panel status line', () => {
    expect(formatSemanticStatus(undefined)).toBe('Ricerca semantica: spenta');
    expect(formatSemanticStatus({ state: 'off' })).toBe('Ricerca semantica: spenta');
    expect(formatSemanticStatus({ state: 'starting' })).toBe('Ricerca semantica: avvio…');
    expect(formatSemanticStatus({ state: 'indexing', done: 12, total: 340 })).toBe('Ricerca semantica: indicizzazione 12/340');
    expect(formatSemanticStatus({ state: 'ready', sections: 2900, model: 'embeddinggemma-300M-Q8_0.gguf' })).toBe(
      'Ricerca semantica: pronta (2900 sezioni, modello embeddinggemma-300M-Q8_0.gguf)',
    );
    expect(formatSemanticStatus({ state: 'unavailable', reason: 'la porta 8091 è occupata da un altro processo' })).toBe(
      'Ricerca semantica: non disponibile: la porta 8091 è occupata da un altro processo',
    );
  });
});

// ---------------------------------------------------------------- ranker fusion
const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));

const EXTRA: Record<string, string> = {
  'Veicoli/Automobile Elettrica.md': '# Automobile Elettrica\nL’automobile con batteria agli ioni di litio si ricarica alla colonnina.\n',
  'Cucina/Ricetta Pasta.md': '# Ricetta Pasta\nLa pasta si cucina in acqua salata.\n',
  '_cuckCoDe/Fixes/Nota Interna.md': '# Nota Interna\nLa macchina è stata riparata.\n',
};

async function build() {
  const fx = createFixtureVault(EXTRA);
  fixtures.push(fx);
  return VaultIndex.build(fx.root);
}

const keyOf = (index: VaultIndex, rel: string, heading?: string | null): string => {
  const found = semanticSections(index).find((s) => s.section.notePath === rel && (heading === undefined || s.section.heading === heading));
  if (!found) throw new Error(`no semantic section for ${rel}#${heading}`);
  return found.key;
};

describe('rankSections with semantic hits', () => {
  it('with no semantic hits (undefined or []) the result is exactly the BM25 ranking', async () => {
    const index = await build();
    const opts: RankOptions[] = [
      { query: 'contrasto colori wcag', areas: ['web'], stack: ['react'] },
      { query: 'errore TS2322 tipo string', areas: ['codice'], mandatory: new Set(['Programmazione/Gestione Errori TypeScript.md']) },
      { query: 'jwt token refresh', areas: [], limit: 5 },
      { query: 'zzzz nessuna corrispondenza', areas: [] },
      { query: 'regole interfaccia', areas: ['web'], excludePrefixes: ['_cuckCoDe/'], excluded: new Set(['Frontend Design/Le 9 House Rules.md']) },
    ];
    for (const o of opts) {
      const base = rankSections(index, o);
      expect(rankSections(index, { ...o, semantic: [] })).toEqual(base);
      expect(rankSections(index, { ...o, semantic: undefined })).toEqual(base);
    }
    expect(rankSections(index, { query: 'contrasto colori wcag', areas: [] }).length).toBeGreaterThan(0);
  });

  it('RRF promotes a semantically relevant section that BM25 does not find, tagged `semantica`', async () => {
    const index = await build();
    const query = 'vettura'; // the note says "automobile": no shared token
    expect(rankSections(index, { query, areas: [] })).toEqual([]);
    const car = keyOf(index, 'Veicoli/Automobile Elettrica.md');
    const ranked = rankSections(index, { query, areas: [], semantic: [{ sectionId: car, cosine: 0.82 }] });
    expect(ranked.map((r) => r.note.path)).toEqual(['Veicoli/Automobile Elettrica.md']);
    expect(ranked[0].reasons).toEqual(['semantica']);
    expect(ranked[0].bm25).toBe(0);
    expect(ranked[0].score).toBeGreaterThan(0);
  });

  it('a section found by both lists beats singletons and keeps the BM25 reason; boosts still apply to fused candidates', async () => {
    const index = await build();
    const q = 'contrasto colori';
    const bm25 = rankSections(index, { query: q, areas: [] });
    expect(bm25.length).toBeGreaterThan(1);
    const second = bm25[1];
    const car = keyOf(index, 'Veicoli/Automobile Elettrica.md');
    const secondKey = keyOf(index, second.note.path, second.section.heading);
    const fused = rankSections(index, {
      query: q,
      areas: ['web'],
      mandatory: new Set(['Veicoli/Automobile Elettrica.md']),
      semantic: [{ sectionId: secondKey, cosine: 0.9 }, { sectionId: car, cosine: 0.7 }],
    });
    const inBoth = fused.find((r) => r.section.id === second.section.id)!;
    expect(inBoth.reasons.slice(0, 2)).toEqual(['BM25', 'semantica']);
    expect(fused[0].section.id).toBe(inBoth.section.id); // rank 2 in BM25 + rank 1 semantic > rank 1 in BM25 only
    const only = fused.find((r) => r.note.path === 'Veicoli/Automobile Elettrica.md')!;
    expect(only.reasons).toEqual(['semantica', 'nota obbligatoria']);
    // the fused score stays on the BM25 scale (top candidate keeps the top BM25 score, before boosts)
    expect(fused[0].score).toBeLessThan(bm25[0].score * 2);
  });

  it('ignores unknown ids, excluded notes and the app’s own _cuckCoDe notes', async () => {
    const index = await build();
    const car = keyOf(index, 'Veicoli/Automobile Elettrica.md');
    const internal = index.notes.get('_cuckCoDe/Fixes/Nota Interna.md')!.sections[0].id;
    expect(internal).toBe('_cuckCoDe/Fixes/Nota Interna.md#Nota Interna');
    const ranked = rankSections(index, {
      query: 'vettura',
      areas: [],
      excluded: new Set(['Veicoli/Automobile Elettrica.md']),
      semantic: [
        { sectionId: 'Inventata/Non Esiste.md', cosine: 0.99 },
        { sectionId: internal, cosine: 0.98 },
        { sectionId: car, cosine: 0.9 },
      ],
    });
    expect(ranked).toEqual([]);
  });
});
