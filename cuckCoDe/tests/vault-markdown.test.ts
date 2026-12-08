import { describe, expect, it } from 'vitest';
import { tokenize } from '../src/main/vault/bm25';
import {
  canvasToMarkdown,
  extractCheckboxes,
  extractTags,
  extractWikilinks,
  parseCanvas,
  parseFrontmatter,
  splitSections,
} from '../src/main/vault/markdown';

describe('parseFrontmatter', () => {
  it('parses scalars, quoted strings, inline lists and indented lists', () => {
    const src = [
      '---',
      'title: Contrasto Colori',
      'quoted: "a: b, c"',
      "single: 'it''s'",
      'tags: [web, "due parole", accessibilita]',
      'aliases:',
      '  - Contrasto',
      '  - WCAG AA',
      'fonti:',
      '- uno',
      '- due',
      'vuoto:',
      '---',
      '# Corpo',
    ].join('\n');
    const fm = parseFrontmatter(src);
    expect(fm.data.title).toBe('Contrasto Colori');
    expect(fm.data.quoted).toBe('a: b, c');
    expect(fm.data.single).toBe("it's");
    expect(fm.data.tags).toEqual(['web', 'due parole', 'accessibilita']);
    expect(fm.data.aliases).toEqual(['Contrasto', 'WCAG AA']);
    expect(fm.data.fonti).toEqual(['uno', 'due']);
    expect(fm.data.vuoto).toBe('');
    expect(fm.body.trim()).toBe('# Corpo');
    expect(fm.bodyStartLine).toBe(14);
  });

  it('handles CRLF, BOM, missing and unterminated frontmatter', () => {
    const crlf = parseFrontmatter('﻿---\r\ntitle: X\r\ntags: [a, b]\r\n---\r\nCorpo\r\n');
    expect(crlf.data).toEqual({ title: 'X', tags: ['a', 'b'] });
    expect(parseFrontmatter('# Solo corpo').data).toEqual({});
    const open = parseFrontmatter('---\ntitle: X\nnessuna chiusura');
    expect(open.data).toEqual({});
    expect(open.bodyStartLine).toBe(1);
  });

  it('round-trips the JSON-quoted scalars written by the write-back builders', () => {
    const v = 'errore "TS2322": <s> | <path> non assegnabile';
    const fm = parseFrontmatter(`---\nerror_signature: ${JSON.stringify(v)}\nlinks: ["[[A]]", "[[B]]"]\n---\n`);
    expect(fm.data.error_signature).toBe(v);
    expect(fm.data.links).toEqual(['[[A]]', '[[B]]']);
  });
});

describe('splitSections', () => {
  it('splits at #, ##, ### with start lines, keeps a preamble and ignores headings inside code fences', () => {
    const body = ['intro', '', '# Uno', 'testo uno', '```', '# non un heading', '```', '## Due', 'testo due', '#### quattro resta nella sezione due'].join('\n');
    const secs = splitSections(body, 10);
    expect(secs.map((s) => [s.heading, s.level, s.startLine])).toEqual([
      [null, 0, 10],
      ['Uno', 1, 12],
      ['Due', 2, 17],
    ]);
    expect(secs[1].text).toContain('# non un heading');
    expect(secs[2].text).toContain('#### quattro');
  });
});

describe('links, tags, checkboxes', () => {
  it('extracts wikilinks with alias, heading and embed forms (not inside code)', () => {
    const links = extractWikilinks('Vedi [[Nota A]], [[Nota B|alias]], [[Nota C#Sezione]], [[Nota D#Sez|alias2]] e ![[Immagine.png]] `[[nel codice]]`\n```\n[[fence]]\n```');
    expect(links).toEqual([
      { target: 'Nota A', heading: null, alias: null, embed: false },
      { target: 'Nota B', heading: null, alias: 'alias', embed: false },
      { target: 'Nota C', heading: 'Sezione', alias: null, embed: false },
      { target: 'Nota D', heading: 'Sez', alias: 'alias2', embed: false },
      { target: 'Immagine.png', heading: null, alias: null, embed: true },
    ]);
  });

  it('extracts tags (not hex colors / code)', () => {
    expect(extractTags('Testo #web e #Front/End ma non #123 né `#codice` colore #6366f1')).toEqual(['web', 'front/end']);
  });

  it('extracts checkboxes with 1-based lines, skipping code fences', () => {
    const cbs = extractCheckboxes(['- [ ] uno', '  * [x] due', '```', '- [ ] finto', '```', '1. [ ] tre', 'testo'].join('\n'), 5);
    expect(cbs.map((c) => [c.line, c.checked, c.text])).toEqual([
      [5, false, 'uno'],
      [6, true, 'due'],
      [10, false, 'tre'],
    ]);
    expect(cbs[0].raw).toBe('- [ ] uno');
  });
});

describe('canvas', () => {
  it('reads text and file nodes; invalid JSON yields nothing', () => {
    const json = JSON.stringify({ nodes: [{ type: 'text', text: 'ciao' }, { type: 'file', file: 'A/B.md' }, { type: 'group' }], edges: [] });
    const c = parseCanvas(json);
    expect(c).toEqual({ texts: ['ciao'], files: ['A/B.md'] });
    expect(canvasToMarkdown(c)).toBe('ciao\n\n[[A/B]]');
    expect(parseCanvas('{rotto')).toEqual({ texts: [], files: [] });
  });
});

describe('tokenize', () => {
  it('lowercases, strips accents, drops stopwords and truncates long words to 6 chars', () => {
    expect(tokenize('Il Contrasto è già accessibilità del TESTO')).toEqual(['contra', 'gia', 'access', 'testo']);
    expect(tokenize('a e di the and')).toEqual([]);
  });
});
