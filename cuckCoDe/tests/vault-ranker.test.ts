import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Bm25Index, tokenize } from '../src/main/vault/bm25';
import { buildInjection } from '../src/main/vault/injector';
import { VaultIndex } from '../src/main/vault/indexer';
import { rankSections } from '../src/main/vault/ranker';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';

const fixtures: FixtureVault[] = [];
afterAll(() => fixtures.forEach((f) => f.cleanup()));

async function vaultWith(files: Record<string, string>) {
  const fx = createFixtureVault(files);
  fixtures.push(fx);
  return VaultIndex.build(fx.root);
}

const order = (r: ReturnType<typeof rankSections>) => r.map((x) => x.note.path);

describe('BM25', () => {
  it('ranks higher term frequency first, saturates, and title weight x2.5 beats a body mention', () => {
    const b = new Bm25Index();
    b.add(1, tokenize('zirconio zirconio zirconio'));
    b.add(2, tokenize('zirconio e molte altre parole diverse che allungano il testo della sezione'));
    b.add(3, tokenize('niente di rilevante qui'));
    const hits = b.search(tokenize('zirconio'));
    expect(hits.map((h) => h.id)).toEqual([1, 2]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);

    const t = new Bm25Index();
    t.add(1, tokenize('testo neutro uno due tre'), tokenize('zirconio'));
    t.add(2, tokenize('testo neutro uno due zirconio'));
    expect(t.search(tokenize('zirconio'))[0].id).toBe(1);
  });

  it('remove() drops a document completely', () => {
    const b = new Bm25Index();
    b.add(1, tokenize('zirconio'));
    b.remove(1);
    expect(b.search(tokenize('zirconio'))).toEqual([]);
    expect(b.size).toBe(0);
  });
});

describe('hybrid ranking', () => {
  it('orders by BM25 over sections', async () => {
    const idx = await vaultWith({
      'Altro/A.md': '# A\nzirconio zirconio zirconio\n',
      'Altro/B.md': '# B\nzirconio in un testo molto più lungo con parole diverse che non c entrano nulla con la ricerca originale\n',
    });
    const r = rankSections(idx, { query: 'zirconio', areas: [] });
    expect(order(r).slice(0, 2)).toEqual(['Altro/A.md', 'Altro/B.md']);
    expect(r[0].reasons).toEqual(['BM25']);
  });

  it('area boost x1.35 flips otherwise identical notes', async () => {
    const body = 'cobalto reattore sicuro\n';
    const idx = await vaultWith({ 'Cybersecurity/Nota Uno.md': `# Nota Uno\n${body}`, 'Programmazione/Nota Due.md': `# Nota Due\n${body}` });
    const sec = rankSections(idx, { query: 'cobalto reattore', areas: ['sicurezza'] });
    const cod = rankSections(idx, { query: 'cobalto reattore', areas: ['codice'] });
    expect(order(sec)[0]).toBe('Cybersecurity/Nota Uno.md');
    expect(order(cod)[0]).toBe('Programmazione/Nota Due.md');
    const none = rankSections(idx, { query: 'cobalto reattore', areas: [] });
    const base = none.find((x) => x.note.path === 'Cybersecurity/Nota Uno.md')!.score;
    expect(sec.find((x) => x.note.path === 'Cybersecurity/Nota Uno.md')!.score / base).toBeCloseTo(1.35, 2);
    expect(sec[0].reasons).toContain('area sicurezza');
  });

  it('stack boost x1.2 when the section mentions the project stack', async () => {
    const idx = await vaultWith({
      'Altro/Pulsante React.md': '# Pulsante React\nmagnete pulsante accessibile react\n',
      'Altro/Pulsante Vuejs.md': '# Pulsante Vuejs\nmagnete pulsante accessibile vuejs\n',
    });
    expect(order(rankSections(idx, { query: 'magnete pulsante', areas: [], stack: ['react'] }))[0]).toBe('Altro/Pulsante React.md');
    expect(order(rankSections(idx, { query: 'magnete pulsante', areas: [], stack: ['vuejs'] }))[0]).toBe('Altro/Pulsante Vuejs.md');
  });

  it('1-hop graph boost: a note linked from the top note outranks an equal unlinked one', async () => {
    const files = {
      'Altro/Alfa.md': '# Alfa\nquarzo quarzo quarzo quarzo [[Charlie]]\n',
      'Altro/Bravo.md': '# Bravo\nquarzo grezzo\n',
      'Altro/Charlie.md': '# Charlie\nquarzo grezzo\n',
    };
    const linked = await vaultWith(files);
    const r = rankSections(linked, { query: 'quarzo', areas: [] });
    expect(order(r)).toEqual(['Altro/Alfa.md', 'Altro/Charlie.md', 'Altro/Bravo.md']);
    expect(r[1].reasons).toContain('link da nota top');
    // control: without the link the alphabetical tie-break keeps Bravo first
    const control = await vaultWith({ ...files, 'Altro/Alfa.md': '# Alfa\nquarzo quarzo quarzo quarzo\n' });
    expect(order(rankSections(control, { query: 'quarzo', areas: [] }))).toEqual(['Altro/Alfa.md', 'Altro/Bravo.md', 'Altro/Charlie.md']);
  });

  it('notes linked from an area MOC get the boost', async () => {
    const idx = await vaultWith({
      'Web Excellence/Delta.md': '# Delta\ncristallo liquido\n',
      'Web Excellence/Gamma.md': '# Gamma\ncristallo liquido\n',
      'Web Excellence/MOC Hub.md': '# MOC Hub\nIndice: [[Gamma]]\n',
    });
    const r = rankSections(idx, { query: 'cristallo', areas: ['web'] });
    expect(order(r).slice(0, 2)).toEqual(['Web Excellence/Gamma.md', 'Web Excellence/Delta.md']);
    expect(r[0].reasons).toContain('link da MOC');
  });

  it('mandatoryNotes of the brief get +30%', async () => {
    const idx = await vaultWith({ 'Altro/Prima.md': '# Prima\nfluorite pura\n', 'Altro/Seconda.md': '# Seconda\nfluorite pura\n' });
    const r = rankSections(idx, { query: 'fluorite', areas: [], mandatory: new Set(['Altro/Seconda.md']) });
    expect(order(r)[0]).toBe('Altro/Seconda.md');
    expect(r[0].score / r[1].score).toBeCloseTo(1.3, 1);
  });

  it('excluded notes are never returned; onlyArea and excludePrefixes filter', async () => {
    const idx = await vaultWith({ 'Altro/Prima.md': '# Prima\nfluorite pura\n', 'Cybersecurity/Seconda.md': '# Seconda\nfluorite pura\n' });
    expect(order(rankSections(idx, { query: 'fluorite', areas: [], excluded: new Set(['Altro/Prima.md']) }))).toEqual(['Cybersecurity/Seconda.md']);
    expect(order(rankSections(idx, { query: 'fluorite', areas: [], onlyArea: 'sicurezza' }))).toEqual(['Cybersecurity/Seconda.md']);
    expect(order(rankSections(idx, { query: 'fluorite', areas: [], excludePrefixes: ['Altro/'] }))).toEqual(['Cybersecurity/Seconda.md']);
  });
});

describe('pins and exclusions in the injection', () => {
  it('pinned notes are always injected (flagged, before the budget); excluded notes never', async () => {
    const idx = await vaultWith({
      'Altro/Fissata.md': '# Fissata\nargomento completamente scollegato dalla domanda\n',
      'Altro/Rilevante.md': '# Rilevante\nrisorsa torio torio torio\n',
    });
    const base = { turnId: 't', prompt: 'torio', areas: [] as never[], index: idx, budget: 1800 };
    const plain = buildInjection(base);
    expect(plain.context.injections.map((i) => i.path)).toEqual(['Altro/Rilevante.md']);
    const pinned = buildInjection({ ...base, pinned: new Set(['Altro/Fissata.md']) });
    const fissata = pinned.context.injections.find((i) => i.path === 'Altro/Fissata.md');
    expect(fissata).toMatchObject({ pinned: true, channel: 'spec' });
    expect(pinned.context.injections[0].path).toBe('Altro/Rilevante.md'); // channel order: quality first in the output
    const excluded = buildInjection({ ...base, excluded: new Set(['Altro/Rilevante.md']) });
    expect(excluded.context.injections.some((i) => i.path === 'Altro/Rilevante.md')).toBe(false);
    // excluded wins over a pin of the same note only when the service removes the pin (injector skips excluded notes)
    const both = buildInjection({ ...base, pinned: new Set(['Altro/Fissata.md']), excluded: new Set(['Altro/Fissata.md']) });
    expect(both.context.injections.some((i) => i.path === 'Altro/Fissata.md')).toBe(false);
  });
});

const REAL_VAULT = process.env.CUCK_REAL_VAULT ?? '';
describe.skipIf(!REAL_VAULT || !fs.existsSync(REAL_VAULT))('real vault (read-only)', () => {
  it('full index is fast and a ranking query takes < 50 ms', async () => {
    const t0 = performance.now();
    const idx = await VaultIndex.build(REAL_VAULT);
    const indexMs = Math.round(performance.now() - t0);
    const opts = { query: 'contrasto colori pulsanti accessibilità landing page tipografia anti-slop', areas: ['web' as const], stack: ['react', 'typescript'] };
    rankSections(idx, opts); // warm-up (JIT)
    const times: number[] = [];
    for (let i = 0; i < 7; i++) {
      const s = performance.now();
      const r = rankSections(idx, opts);
      times.push(performance.now() - s);
      expect(r.length).toBeGreaterThan(0);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    // eslint-disable-next-line no-console
    console.log(`[real vault] notes=${idx.stats.noteCount} sections=${idx.stats.sectionCount} links=${idx.stats.linkCount} indexMs=${indexMs} rankMedianMs=${median.toFixed(2)} rankMaxMs=${times[times.length - 1].toFixed(2)}`);
    expect(idx.stats.noteCount).toBeGreaterThan(100);
    expect(median).toBeLessThan(50);
    const inj = buildInjection({ turnId: 'real', prompt: 'migliora il contrasto dei pulsanti della landing', areas: ['web'], index: idx, budget: 2400 });
    expect(inj.context.totalTokens).toBeLessThanOrEqual(2400);
  }, 60_000);
});
