// Vault indexer (pure Node, no electron): scan, in-memory index, incremental re-index, Obsidian-style link resolution,
// bidirectional graph, MOC detection and BM25 over sections.
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { VaultArea } from '../../shared/types';
import { areaOfPath, loadAreaOverrides } from './areas';
import { Bm25Index, tokenize } from './bm25';
import { LinkGraph } from './graph';
import {
  canvasToMarkdown,
  extractCheckboxes,
  extractTags,
  extractWikilinks,
  firstHeading,
  fmList,
  fmString,
  parseCanvas,
  parseFrontmatter,
  splitSections,
  type Checkbox,
  type Frontmatter,
  type WikiLink,
} from './markdown';

export const SKIP_DIRS = new Set(['.obsidian', '.git', '.trash', 'node_modules']);
export const MAX_NOTE_BYTES = 1024 * 1024 * 2;

export interface IndexedSection {
  /** Internal numeric id (BM25 document id). */
  uid: number;
  /** "path#heading" (or "path" for the preamble). */
  id: string;
  notePath: string;
  heading: string | null;
  level: number;
  startLine: number;
  text: string;
}

export interface IndexedNote {
  path: string;
  title: string;
  area: VaultArea;
  kind: 'md' | 'canvas';
  frontmatter: Frontmatter;
  tags: string[];
  aliases: string[];
  sections: IndexedSection[];
  checkboxes: Checkbox[];
  links: WikiLink[];
  isMoc: boolean;
  size: number;
  mtimeMs: number;
}

export interface ParsedNote {
  title: string;
  frontmatter: Frontmatter;
  tags: string[];
  aliases: string[];
  sections: Array<{ heading: string | null; level: number; startLine: number; text: string }>;
  checkboxes: Checkbox[];
  links: WikiLink[];
}

const baseNameOf = (rel: string) => path.posix.basename(rel).replace(/\.(md|canvas)$/i, '');

export function isMocTitle(title: string): boolean {
  return /^00\s*-/.test(title) || /moc|mappa/i.test(title);
}

/** Parses one file's raw text (md or canvas) into the structure the index stores. */
export function parseNote(rel: string, raw: string, kind: 'md' | 'canvas'): ParsedNote {
  if (kind === 'canvas') {
    const md = canvasToMarkdown(parseCanvas(raw));
    const sections = splitSections(md);
    return {
      title: baseNameOf(rel),
      frontmatter: {},
      tags: extractTags(md),
      aliases: [],
      sections,
      checkboxes: extractCheckboxes(md),
      links: extractWikilinks(md),
    };
  }
  const fm = parseFrontmatter(raw);
  const title = fmString(fm.data, 'title').trim() || firstHeading(fm.body) || baseNameOf(rel);
  const tags = new Set<string>([...extractTags(fm.body), ...fmList(fm.data, 'tags').map((t) => t.replace(/^#/, '').toLowerCase())]);
  return {
    title,
    frontmatter: fm.data,
    tags: [...tags],
    aliases: [...fmList(fm.data, 'aliases'), ...fmList(fm.data, 'alias')],
    sections: splitSections(fm.body, fm.bodyStartLine),
    checkboxes: extractCheckboxes(fm.body, fm.bodyStartLine),
    links: extractWikilinks(fm.body),
  };
}

export interface VaultStats {
  noteCount: number;
  sectionCount: number;
  linkCount: number;
}

export class VaultIndex {
  readonly notes = new Map<string, IndexedNote>();
  readonly graph = new LinkGraph();
  readonly bm25 = new Bm25Index();
  private sectionByUid = new Map<number, IndexedSection>();
  private nextUid = 1;
  private byName = new Map<string, string[]>();
  private byAlias = new Map<string, string>();
  /** Folder -> area overrides from <root>/.cuckcode-vault.json (loaded at build time). */
  areaOverrides: ReadonlyMap<string, VaultArea> = new Map();

  constructor(readonly root: string) {}

  // ------------------------------------------------------------ building
  /** Full scan of `root`. Skips .obsidian/.git/.trash/node_modules. */
  static async build(root: string): Promise<VaultIndex> {
    const index = new VaultIndex(path.resolve(root));
    index.areaOverrides = await loadAreaOverrides(index.root);
    const files = await listVaultFiles(index.root);
    const BATCH = 24;
    for (let i = 0; i < files.length; i += BATCH) {
      const batch = await Promise.all(files.slice(i, i + BATCH).map((f) => readNoteFile(index.root, f)));
      for (const r of batch) if (r) index.addParsed(r.rel, r.raw, r.size, r.mtimeMs, false);
    }
    index.rebuildLookups();
    index.relinkAll();
    return index;
  }

  private addParsed(rel: string, raw: string, size: number, mtimeMs: number, relink: boolean): void {
    this.dropNote(rel);
    const kind = /\.canvas$/i.test(rel) ? 'canvas' : 'md';
    const p = parseNote(rel, raw, kind);
    const sections: IndexedSection[] = p.sections.map((s) => ({
      uid: this.nextUid++,
      id: s.heading ? `${rel}#${s.heading}` : rel,
      notePath: rel,
      heading: s.heading,
      level: s.level,
      startLine: s.startLine,
      text: s.text,
    }));
    const note: IndexedNote = {
      path: rel,
      title: p.title,
      area: areaOfPath(rel, this.areaOverrides),
      kind,
      frontmatter: p.frontmatter,
      tags: p.tags,
      aliases: p.aliases,
      sections,
      checkboxes: p.checkboxes,
      links: p.links,
      isMoc: isMocTitle(p.title),
      size,
      mtimeMs,
    };
    this.notes.set(rel, note);
    const titleTokens = tokenize(`${note.title} ${note.path.replace(/[/\\]/g, ' ')}`);
    for (const s of sections) {
      this.sectionByUid.set(s.uid, s);
      const weighted = [...titleTokens, ...(s.heading ? tokenize(s.heading) : [])];
      this.bm25.add(s.uid, tokenize(s.text), weighted);
    }
    if (relink) {
      this.rebuildLookups();
      this.relinkAll(); // a new/changed name can resolve links of any note
    }
  }

  private dropNote(rel: string): void {
    const prev = this.notes.get(rel);
    if (!prev) return;
    for (const s of prev.sections) {
      this.bm25.remove(s.uid);
      this.sectionByUid.delete(s.uid);
    }
    this.notes.delete(rel);
    this.graph.removeNode(rel);
  }

  private rebuildLookups(): void {
    this.byName.clear();
    this.byAlias.clear();
    for (const n of this.notes.values()) {
      const key = baseNameOf(n.path).toLowerCase();
      const list = this.byName.get(key);
      if (list) list.push(n.path);
      else this.byName.set(key, [n.path]);
      for (const a of n.aliases) {
        const k = a.toLowerCase();
        if (!this.byAlias.has(k)) this.byAlias.set(k, n.path);
      }
    }
  }

  private relinkAll(): void {
    for (const n of this.notes.values()) this.relinkNote(n);
  }

  private relinkNote(n: IndexedNote): void {
    const targets = new Set<string>();
    for (const l of n.links) {
      const r = this.resolveLink(l.target, n.path);
      if (r) targets.add(r);
    }
    this.graph.setOut(n.path, targets);
  }

  // ------------------------------------------------------------ incremental
  /** Re-reads one file (< 50 ms). Returns false when it vanished / is not indexable. */
  async updateFile(rel: string): Promise<boolean> {
    const clean = rel.replace(/\\/g, '/');
    if (!/\.(md|canvas)$/i.test(clean) || clean.split('/').some((s) => SKIP_DIRS.has(s))) return false;
    const r = await readNoteFile(this.root, clean);
    if (!r) {
      this.removeFile(clean);
      return false;
    }
    const isNew = !this.notes.has(clean);
    this.addParsed(clean, r.raw, r.size, r.mtimeMs, false);
    const note = this.notes.get(clean);
    if (isNew) {
      this.rebuildLookups();
      this.relinkAll();
    } else if (note) {
      this.rebuildLookups(); // aliases may have changed
      this.relinkNote(note);
    }
    return true;
  }

  removeFile(rel: string): void {
    const clean = rel.replace(/\\/g, '/');
    if (!this.notes.has(clean)) return;
    this.dropNote(clean);
    this.rebuildLookups();
    this.relinkAll();
  }

  // ------------------------------------------------------------ lookup
  /**
   * Obsidian-style resolution: file name (case-insensitive, no extension) -> partial path -> alias.
   * Ties prefer the note closest to `from` (same folder), then the shortest path.
   */
  resolveLink(target: string, from?: string): string | null {
    let t = target.trim().replace(/\\/g, '/').replace(/\.(md|canvas)$/i, '');
    if (!t) return from ?? null; // [[#Heading]] -> same note
    t = t.replace(/^\/+/, '');
    const pick = (cands: string[]): string | null => {
      if (cands.length === 0) return null;
      if (cands.length === 1) return cands[0];
      const dir = from ? path.posix.dirname(from) : '';
      return [...cands].sort((a, b) => {
        const sa = path.posix.dirname(a) === dir ? 0 : 1;
        const sb = path.posix.dirname(b) === dir ? 0 : 1;
        return sa - sb || a.length - b.length || a.localeCompare(b);
      })[0];
    };
    const lower = t.toLowerCase();
    if (!lower.includes('/')) {
      const byName = pick(this.byName.get(lower) ?? []);
      if (byName) return byName;
    } else {
      const suffix = `/${lower}`;
      const partial: string[] = [];
      for (const p of this.notes.keys()) {
        const noExt = p.replace(/\.(md|canvas)$/i, '').toLowerCase();
        if (noExt === lower || noExt.endsWith(suffix)) partial.push(p);
      }
      const r = pick(partial);
      if (r) return r;
      const byLast = pick(this.byName.get(lower.split('/').pop() ?? '') ?? []);
      if (byLast) return byLast;
    }
    return this.byAlias.get(lower) ?? null;
  }

  getSection(uid: number): IndexedSection | undefined {
    return this.sectionByUid.get(uid);
  }

  /** Section of `rel` whose heading matches (case-insensitive exact, then prefix, then contains). */
  findSection(rel: string, heading: string): IndexedSection | null {
    const note = this.notes.get(rel);
    if (!note) return null;
    const h = heading.trim().toLowerCase();
    const lows = note.sections.map((s) => (s.heading ?? '').toLowerCase());
    let i = lows.findIndex((x) => x === h);
    if (i < 0) i = lows.findIndex((x) => x.startsWith(h));
    if (i < 0) i = lows.findIndex((x) => h !== '' && x.includes(h));
    return i >= 0 ? note.sections[i] : null;
  }

  get stats(): VaultStats {
    let sectionCount = 0;
    for (const n of this.notes.values()) sectionCount += n.sections.length;
    return { noteCount: this.notes.size, sectionCount, linkCount: this.graph.edgeCount };
  }

  /** Notes whose frontmatter/title match `pred`. */
  filterNotes(pred: (n: IndexedNote) => boolean): IndexedNote[] {
    const out: IndexedNote[] = [];
    for (const n of this.notes.values()) if (pred(n)) out.push(n);
    return out;
  }
}

async function listVaultFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() && /\.(md|canvas)$/i.test(e.name)) {
        out.push(rel ? `${rel}/${e.name}` : e.name);
      }
    }
  };
  await walk(root, '');
  return out.sort();
}

async function readNoteFile(root: string, rel: string): Promise<{ rel: string; raw: string; size: number; mtimeMs: number } | null> {
  try {
    const abs = path.join(root, ...rel.split('/'));
    const st = await fsp.stat(abs);
    if (!st.isFile() || st.size > MAX_NOTE_BYTES) return null;
    return { rel, raw: await fsp.readFile(abs, 'utf8'), size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}
