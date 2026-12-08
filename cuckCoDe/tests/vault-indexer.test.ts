import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { areaOfPath, detectTurnAreas } from '../src/main/vault/areas';
import { tokenize } from '../src/main/vault/bm25';
import { VaultIndex } from '../src/main/vault/indexer';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';

let fx: FixtureVault;
let index: VaultIndex;

beforeAll(async () => {
  fx = createFixtureVault();
  index = await VaultIndex.build(fx.root);
});
afterAll(() => fx.cleanup());

describe('scan', () => {
  it('indexes .md and .canvas, skipping .obsidian / .trash', () => {
    const paths = [...index.notes.keys()];
    expect(paths).toContain('Web Excellence/Contrasto Colori.md');
    expect(paths).toContain('Programmazione/Piano Rilascio.canvas');
    expect(paths.some((p) => p.startsWith('.trash') || p.startsWith('.obsidian'))).toBe(false);
    expect(index.stats.noteCount).toBe(paths.length);
    expect(index.stats.sectionCount).toBeGreaterThan(paths.length);
    expect(index.stats.linkCount).toBeGreaterThan(5);
  });

  it('title: frontmatter title > first h1 > file name; kind and area from the first-level folder', () => {
    expect(index.notes.get('Web Excellence/00 - MOC Web.md')?.title).toBe('MOC Web Excellence');
    expect(index.notes.get('Programmazione/Gestione Errori TypeScript.md')?.title).toBe('Gestione Errori TypeScript');
    expect(index.notes.get('Programmazione/Piano Rilascio.canvas')).toMatchObject({ kind: 'canvas', title: 'Piano Rilascio', area: 'codice' });
    expect(index.notes.get('Frontend Design/Le 9 House Rules.md')?.area).toBe('web');
    expect(index.notes.get('Sviluppo giochi/Roblox Luau Basi.md')?.area).toBe('giochi');
    expect(areaOfPath('Cybersecurity/x.md')).toBe('sicurezza');
    expect(areaOfPath('Agentic Engineering/x.md')).toBe('agenti');
    expect(areaOfPath('AI & Machine Learning/x.md')).toBe('ai');
    expect(areaOfPath('Boh/x.md')).toBe('altro');
  });

  it('sections carry heading and start line; frontmatter aliases/tags are collected', () => {
    const n = index.notes.get('Web Excellence/Contrasto Colori.md')!;
    expect(n.aliases).toEqual(['Contrasto', 'WCAG AA']);
    expect(n.tags).toContain('accessibilita');
    const pulsanti = n.sections.find((s) => s.heading === 'Pulsanti')!;
    expect(pulsanti.id).toBe('Web Excellence/Contrasto Colori.md#Pulsanti');
    expect(pulsanti.startLine).toBe(9);
    expect(index.findSection('Web Excellence/Contrasto Colori.md', 'pulsan')?.heading).toBe('Pulsanti');
  });

  it('MOC detection: "00 -" prefix, MOC/Mappa in the title', () => {
    expect(index.notes.get('Web Excellence/00 - MOC Web.md')?.isMoc).toBe(true);
    expect(index.notes.get('Agentic Engineering/MOC Agenti.md')?.isMoc).toBe(true);
    expect(index.notes.get('Web Excellence/Contrasto Colori.md')?.isMoc).toBe(false);
  });
});

describe('Obsidian-style link resolution + graph', () => {
  it('resolves by file name (case-insensitive), partial path, alias and heading links', () => {
    const contrasto = 'Web Excellence/Contrasto Colori.md';
    expect(index.resolveLink('contrasto colori')).toBe(contrasto);
    expect(index.resolveLink('Contrasto Colori.md')).toBe(contrasto);
    expect(index.resolveLink('Web Excellence/Contrasto Colori')).toBe(contrasto);
    expect(index.resolveLink('excellence/contrasto colori')).toBe(contrasto);
    expect(index.resolveLink('WCAG AA')).toBe(contrasto); // alias
    expect(index.resolveLink('Contrasto')).toBe(contrasto); // alias
    expect(index.resolveLink('Programmazione/Piano Rilascio')).toBe('Programmazione/Piano Rilascio.canvas');
    expect(index.resolveLink('Non esiste')).toBeNull();
  });

  it('builds bidirectional links, including alias, heading and canvas file-node links', () => {
    const contrasto = 'Web Excellence/Contrasto Colori.md';
    expect(index.graph.outLinks('Web Excellence/00 - MOC Web.md').sort()).toEqual(
      [contrasto, 'Web Excellence/Tipografia Editoriale.md', 'Web Excellence/Atlante Anti-Slop.md'].sort(),
    );
    expect(index.graph.backLinks(contrasto).sort()).toEqual(['Web Excellence/00 - MOC Web.md', 'Web Excellence/Atlante Anti-Slop.md']);
    // canvas file node -> note
    expect(index.graph.backLinks('Programmazione/Gestione Errori TypeScript.md')).toContain('Programmazione/Piano Rilascio.canvas');
    expect(index.graph.neighbors(contrasto)).toContain('Web Excellence/Atlante Anti-Slop.md');
  });
});

describe('incremental re-index', () => {
  it('updates a single file: new text becomes searchable, old text disappears, links are re-resolved', async () => {
    const local = createFixtureVault();
    try {
      const idx = await VaultIndex.build(local.root);
      const hitsFor = (q: string) => idx.bm25.search(tokenize(q)).length;
      expect(hitsFor('quasar')).toBe(0);
      expect(hitsFor('interlinea')).toBeGreaterThan(0);

      local.write('Web Excellence/Tipografia Editoriale.md', '# Tipografia Editoriale\nNuova sezione sul quasar luminoso. Vedi [[Autenticazione JWT]].\n');
      expect(await idx.updateFile('Web Excellence/Tipografia Editoriale.md')).toBe(true);
      expect(hitsFor('quasar')).toBe(1);
      expect(hitsFor('interlinea')).toBe(0);
      expect(idx.graph.outLinks('Web Excellence/Tipografia Editoriale.md')).toEqual(['Cybersecurity/Autenticazione JWT.md']);
      expect(idx.graph.backLinks('Cybersecurity/Autenticazione JWT.md')).toContain('Web Excellence/Tipografia Editoriale.md');
    } finally {
      local.cleanup();
    }
  });

  it('a new file resolves previously dangling links; removing it dangles them again', async () => {
    const local = createFixtureVault({ 'Programmazione/Orfana.md': '# Orfana\nrimanda a [[Nota Futura]]\n' });
    try {
      const idx = await VaultIndex.build(local.root);
      expect(idx.graph.outLinks('Programmazione/Orfana.md')).toEqual([]);
      local.write('Programmazione/Nota Futura.md', '# Nota Futura\ncontenuto\n');
      await idx.updateFile('Programmazione/Nota Futura.md');
      expect(idx.graph.outLinks('Programmazione/Orfana.md')).toEqual(['Programmazione/Nota Futura.md']);
      expect(idx.graph.backLinks('Programmazione/Nota Futura.md')).toEqual(['Programmazione/Orfana.md']);

      fs.rmSync(path.join(local.root, 'Programmazione', 'Nota Futura.md'));
      expect(await idx.updateFile('Programmazione/Nota Futura.md')).toBe(false);
      expect(idx.notes.has('Programmazione/Nota Futura.md')).toBe(false);
      expect(idx.graph.outLinks('Programmazione/Orfana.md')).toEqual([]);
    } finally {
      local.cleanup();
    }
  });

  it('ignores non-note files and skipped folders', async () => {
    expect(await index.updateFile('.obsidian/x.md')).toBe(false);
    expect(await index.updateFile('Programmazione/immagine.png')).toBe(false);
  });
});

describe('turn area detection', () => {
  it('keywords + file extensions; always `codice` when modifying code', () => {
    expect(detectTurnAreas({ prompt: 'sistema il layout della landing e il colore dei pulsanti', files: ['src/App.tsx'] })[0]).toBe('web');
    expect(detectTurnAreas({ prompt: 'verifica auth, token e password contro XSS' })).toContain('sicurezza');
    expect(detectTurnAreas({ prompt: 'scrivi uno script luau per roblox' })).toContain('giochi');
    expect(detectTurnAreas({ prompt: 'migliora il prompt dell’agente LLM con MCP' })).toContain('agenti');
    expect(detectTurnAreas({ prompt: 'rinomina una variabile', modifyingCode: true })).toContain('codice');
    expect(detectTurnAreas({ prompt: 'ciao' })).toEqual([]);
    expect(detectTurnAreas({ prompt: 'x', files: ['a.ts'] })).toContain('codice');
  });
});
