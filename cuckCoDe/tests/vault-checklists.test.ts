import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractChecklistItems, readNoteContent, tickCheckboxInCanvas, tickCheckboxInText, tickInFile } from '../src/main/vault/checklists';
import { VaultIndex } from '../src/main/vault/indexer';
import { makeTempDir, removeDir } from './helpers/harness';
import { createFixtureVault, type FixtureVault } from './helpers/vault-fixture';

let fx: FixtureVault;
let index: VaultIndex;
beforeAll(async () => {
  fx = createFixtureVault();
  index = await VaultIndex.build(fx.root);
});
afterAll(() => fx.cleanup());

describe('extractChecklistItems (audit enrichment)', () => {
  it('returns only unchecked items of checklist notes of the requested areas', () => {
    const items = extractChecklistItems(index, ['codice']);
    expect(items.map((i) => i.text)).toEqual(['Eseguire i test automatici', 'Controllare la build di produzione']);
    expect(items[0]).toMatchObject({ title: 'Pre-Flight Verification Checklist', path: 'Programmazione/Pre-Flight Verification Checklist.md' });
    expect(extractChecklistItems(index, ['web'])).toEqual([]); // no checklist note in that area of the fixture
  });

  it('respects the max', () => {
    expect(extractChecklistItems(index, ['codice'], 1)).toHaveLength(1);
  });
});

describe('readNoteContent', () => {
  it('md: title from frontmatter/h1, todos with original lines', () => {
    const raw = ['---', 'title: Il mio piano', '---', '# Titolo', '- [ ] Prima voce', '- [x] Fatta', '- [ ] Seconda voce'].join('\n');
    const c = readNoteContent(raw, 'md', 'file');
    expect(c.title).toBe('Il mio piano');
    expect(c.todos.map((t) => [t.text, t.line, t.checked])).toEqual([
      ['Prima voce', 5, false],
      ['Fatta', 6, true],
      ['Seconda voce', 7, false],
    ]);
    expect(readNoteContent('# Solo h1\ntesto', 'md', 'file').title).toBe('Solo h1');
    expect(readNoteContent('testo', 'md', 'nomefile').title).toBe('nomefile');
  });

  it('canvas: text nodes become the body, checkboxes the todos', () => {
    const c = readNoteContent(fx.read('Programmazione/Piano Rilascio.canvas'), 'canvas', 'Piano Rilascio');
    expect(c.todos.map((t) => t.text)).toEqual(['Scrivere changelog', 'Taggare la versione']);
    expect(c.markdown).toContain('[[Programmazione/Gestione Errori TypeScript]]');
  });
});

describe('safe ticking', () => {
  it('ticks only the checkbox characters of the matching, unchanged line (CRLF preserved)', () => {
    const text = '# T\r\n- [ ] uno\r\n- [ ] due\r\ncoda';
    const next = tickCheckboxInText(text, 3, '- [ ] due');
    expect(next).toBe('# T\r\n- [ ] uno\r\n- [x] due\r\ncoda');
  });

  it('skips when the line changed, moved, or is already ticked', () => {
    const text = '- [ ] uno\n- [ ] due';
    expect(tickCheckboxInText(text, 2, '- [ ] uno')).toBeNull(); // different content on that line
    expect(tickCheckboxInText(`intro\n${text}`, 2, '- [ ] due')).toBeNull(); // the line moved
    expect(tickCheckboxInText('- [x] uno', 1, '- [x] uno')).toBeNull();
    expect(tickCheckboxInText(text, 99, '- [ ] due')).toBeNull();
  });

  it('canvas: ticks the single JSON-escaped occurrence in place, keeps the formatting, skips ambiguous/missing', () => {
    const raw = fx.read('Programmazione/Piano Rilascio.canvas');
    const next = tickCheckboxInCanvas(raw, '- [ ] Scrivere changelog')!;
    expect(next).toContain('- [x] Scrivere changelog');
    expect(next).toContain('- [ ] Taggare la versione');
    expect(next.replace('- [x] Scrivere', '- [ ] Scrivere')).toBe(raw); // nothing else changed (tabs, ids, order)
    expect(tickCheckboxInCanvas(raw, '- [ ] Voce inesistente')).toBeNull();
    const dup = raw.replace('Taggare la versione', 'Scrivere changelog');
    expect(tickCheckboxInCanvas(dup, '- [ ] Scrivere changelog')).toBeNull();
  });

  describe('on disk', () => {
    let dir: string;
    beforeAll(() => {
      dir = makeTempDir('cuck-tick');
    });
    afterAll(() => removeDir(dir));

    it('md: modifies only the checkbox bytes; a second tick and a stale line are no-ops', async () => {
      const f = path.join(dir, 'nota.md');
      const original = '# Piano\n- [ ] Prima voce\n- [ ] Seconda voce\n';
      fs.writeFileSync(f, original);
      expect(await tickInFile(f, 'md', { line: 2, raw: '- [ ] Prima voce' })).toBe(true);
      expect(fs.readFileSync(f, 'utf8')).toBe('# Piano\n- [x] Prima voce\n- [ ] Seconda voce\n');
      expect(await tickInFile(f, 'md', { line: 2, raw: '- [ ] Prima voce' })).toBe(false);
      fs.writeFileSync(f, '# Piano\n- [ ] Prima voce modificata\n- [ ] Seconda voce\n');
      expect(await tickInFile(f, 'md', { line: 2, raw: '- [ ] Prima voce' })).toBe(false);
      expect(fs.readFileSync(f, 'utf8')).toBe('# Piano\n- [ ] Prima voce modificata\n- [ ] Seconda voce\n');
    });

    it('canvas on disk', async () => {
      const f = path.join(dir, 'piano.canvas');
      fs.writeFileSync(f, fx.read('Programmazione/Piano Rilascio.canvas'));
      expect(await tickInFile(f, 'canvas', { line: 0, raw: '- [ ] Taggare la versione' })).toBe(true);
      expect(fs.readFileSync(f, 'utf8')).toContain('- [x] Taggare la versione');
    });

    it('refuses missing / oversized files', async () => {
      expect(await tickInFile(path.join(dir, 'manca.md'), 'md', { line: 1, raw: '- [ ] x' })).toBe(false);
    });
  });
});
