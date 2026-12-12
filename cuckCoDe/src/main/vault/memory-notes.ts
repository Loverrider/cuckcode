// Pure render/parse for the linked memory notes written under <vault>/_cuckCoDe/ (no I/O).
//   00 - cuckCoDe.md   map of content        Preferenze.md   global facts (editable)      Projects/<Nome>.md   project hub (editable memory section)
// Facts are grouped by trust label (Dette da te / Verificate / Da verificare) and carry an Obsidian block id (^m-xxxxxxxx).
// The user may edit the fact lines in Obsidian: `parseEditable` + `planIngest` turn those edits back into memory operations.
import { createHash } from 'node:crypto';
import type { MemoryCategory, MemoryChatEntry, MemoryFact, MemoryProjectEntry, MemorySource } from '../../shared/types';
import { normalizeProjectKey } from '../services/chat-store';
import { fmString, type Frontmatter } from './markdown';
import { MEMORY_MOC_REL, MEMORY_PREFS_REL, MEMORY_PROJECTS_DIR, slugify } from './vault-paths';

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = ['preference', 'decision', 'architecture', 'convention', 'fact', 'fix'];

const MAX_FACT_CHARS = 600;
const MOC_RECENT = 10;
const HUB_LINKS = 20;
const HUB_CHATS = 12;
const HUB_VAULT_NOTES = 15;
const MAP_NOTE_TITLE = '00 - Mappa Globale del Vault';

export const GROUP_HEADINGS: Record<MemorySource, string> = {
  user: 'Dette da te',
  verified: 'Verificate',
  model: 'Da verificare (salvate dal modello)',
};
const GROUP_ORDER: readonly MemorySource[] = ['user', 'verified', 'model'];
const HUB_SECTION = 'Memoria del progetto';

export interface NotesIndexView {
  notes: ReadonlyMap<string, { path: string; title: string; frontmatter: Frontmatter }>;
}

export function isMemoryCategory(v: unknown): v is MemoryCategory {
  return typeof v === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(v);
}

export function sourceOf(f: Pick<MemoryFact, 'source'>): MemorySource {
  return f.source === 'user' || f.source === 'verified' ? f.source : 'model';
}

export function squashLine(s: string, max = MAX_FACT_CHARS): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** sha256 of the content with normalized line endings (a CRLF-converted copy is the same note). */
export function contentHash(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function normalizeEol(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

/** Removes the volatile `aggiornato:` frontmatter line so unchanged content never triggers a rewrite on a new day. */
export function stripUpdatedLine(s: string): string {
  return normalizeEol(s).replace(/^aggiornato: .*$/m, 'aggiornato: -');
}

// ---------------------------------------------------------------- ids & names
/** Deterministic, per-file-unique Obsidian block ids (`m-` + 8 hex) derived from the fact uuid. */
export function assignBlockIds(facts: readonly MemoryFact[]): Map<string, string> {
  const sorted = [...facts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const f of sorted) {
    let cand = f.id.replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 8);
    for (let n = 0; cand.length < 8 || taken.has(cand); n++) {
      cand = createHash('sha1').update(`${f.id}:${n}`).digest('hex').slice(0, 8);
    }
    taken.add(cand);
    out.set(f.id, `m-${cand}`);
  }
  return out;
}

function safeFileName(name: string): string {
  const s = name
    .replace(/[\\/:*?"<>|#^[\]\0]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 60)
    .trim();
  return s || 'progetto';
}

/** Hub file base name per project root. Two projects with the same folder name both get `<Nome> (<4 hex of the root hash>)`. */
export function assignHubNames(projects: ReadonlyArray<Pick<MemoryProjectEntry, 'root' | 'name'>>): Map<string, string> {
  const base = projects.map((p) => ({ root: p.root, name: safeFileName(p.name) }));
  const count = new Map<string, number>();
  for (const b of base) count.set(b.name.toLowerCase(), (count.get(b.name.toLowerCase()) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const b of base) {
    const clash = (count.get(b.name.toLowerCase()) ?? 0) > 1;
    const suffix = clash ? ` (${createHash('sha1').update(normalizeProjectKey(b.root)).digest('hex').slice(0, 4)})` : '';
    out.set(b.root, `${b.name}${suffix}`);
  }
  return out;
}

export function hubRel(hubName: string): string {
  return `${MEMORY_PROJECTS_DIR}/${hubName}.md`;
}

/** `[[<vault path without .md>|<title>]]`: path form, so duplicate base names never resolve to the wrong note. */
export function pathLink(rel: string, title?: string): string {
  const target = rel.replace(/\.md$/i, '');
  const label = (title ?? '').replace(/[[\]|#^\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || target.split('/').pop() || target;
  return `[[${target}|${label}]]`;
}

const quote = (s: string): string => JSON.stringify(s.replace(/\r?\n/g, ' ').trim());

// ---------------------------------------------------------------- fact groups
function factLine(f: MemoryFact, blockId: string): string {
  return `- **[${f.category}]** ${squashLine(f.text)} ^${blockId}`;
}

function renderGroups(facts: readonly MemoryFact[], ids: ReadonlyMap<string, string>, level: number): string[] {
  const h = '#'.repeat(level);
  const lines: string[] = [];
  for (const g of GROUP_ORDER) {
    lines.push(`${h} ${GROUP_HEADINGS[g]}`, '');
    const members = facts.filter((f) => !f.superseded && sourceOf(f) === g).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    for (const f of members) lines.push(factLine(f, ids.get(f.id) ?? assignBlockIds([f]).get(f.id)!));
    if (members.length) lines.push('');
  }
  return lines;
}

const EDIT_HELP =
  '> Puoi modificare, cancellare o aggiungere righe `- testo`: cuckCoDe le rilegge. Le righe in «Da verificare» le ha scritte il modello e non sono considerate vere finché non le sposti in «Dette da te» o «Verificate».';

export function renderPreferences(globalFacts: readonly MemoryFact[], date: string): string {
  const ids = assignBlockIds(globalFacts);
  return [
    '---',
    'tipo: memoria',
    'tags: [cuckcode]',
    `aggiornato: ${date}`,
    '---',
    '# Preferenze',
    '',
    EDIT_HELP,
    '',
    ...renderGroups(globalFacts, ids, 2),
  ]
    .join('\n')
    .replace(/\n+$/, '\n');
}

// ---------------------------------------------------------------- project hub
export interface HubInput {
  project: MemoryProjectEntry;
  hubName: string;
  facts: readonly MemoryFact[];
  chats: readonly MemoryChatEntry[];
}

function noteDate(rel: string): string {
  return /^(\d{4}-\d{2}-\d{2})/.exec(rel.split('/').pop() ?? '')?.[1] ?? '';
}

function recentNotes(index: NotesIndexView | null, dir: string, keep: (n: { path: string; frontmatter: Frontmatter }) => boolean, limit: number) {
  if (!index) return [];
  const prefix = `_cuckCoDe/${dir}/`;
  const out: Array<{ path: string; title: string; frontmatter: Frontmatter }> = [];
  for (const n of index.notes.values()) if (n.path.startsWith(prefix) && /\.md$/i.test(n.path) && keep(n)) out.push(n);
  return out.sort((a, b) => noteDate(b.path).localeCompare(noteDate(a.path)) || (a.path < b.path ? -1 : 1)).slice(0, limit);
}

/** true when the note's `progetto` (wikilink to this hub) or `project` (plain name) points at this project. */
export function noteBelongsToProject(fm: Frontmatter, name: string, hubName: string): boolean {
  for (const key of ['progetto', 'project']) {
    const v = fmString(fm, key).trim();
    if (!v) continue;
    const link = /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(v);
    if (link) {
      if (link[1].replace(/\.md$/i, '').toLowerCase() === `${MEMORY_PROJECTS_DIR}/${hubName}`.toLowerCase()) return true;
    } else if (v.toLowerCase() === name.toLowerCase()) return true;
  }
  return false;
}

/** "How to verify this project": commands that passed in verified goals/fixes. Its own `##` section, so the read-back of
 * "Memoria del progetto" never turns these lines into facts. */
function renderVerifiedCommands(cmds: MemoryProjectEntry['verifiedCommands']): string[] {
  if (!cmds?.length) return [];
  const code = (c: string): string => (c.includes('`') ? `\`\` ${c} \`\`` : `\`${c}\``);
  return [
    '## Come si verifica',
    '',
    '> Comandi di test/build riusciti in goal chiusi con verifica o in fix verificate (fonte: verificato). Generato da cuckCoDe.',
    '',
    ...cmds.map((c) => `- ${code(squashLine(c.command, 200))} — ok ${new Date(c.at).toISOString().slice(0, 10)}`),
    '',
  ];
}

export function renderProjectHub(i: HubInput, index: NotesIndexView | null, date: string): string {
  const p = i.project;
  const ids = assignBlockIds(i.facts);
  const title = (rel: string) => index?.notes.get(rel)?.title ?? rel.split('/').pop()!.replace(/\.(md|canvas)$/i, '');
  const slug = slugify(p.name, 40);
  const section = (heading: string, dir: string, keep: (n: { path: string; frontmatter: Frontmatter }) => boolean): string[] => {
    const notes = recentNotes(index, dir, keep, HUB_LINKS);
    return notes.length ? [`## ${heading}`, '', ...notes.map((n) => `- ${pathLink(n.path, n.title)}`), ''] : [];
  };
  const byFm = (n: { frontmatter: Frontmatter }) => noteBelongsToProject(n.frontmatter, p.name, i.hubName);
  const lines: string[] = [
    '---',
    'tipo: progetto',
    `percorso: ${quote(p.root)}`,
    `stack: [${p.stack.map((s) => quote(s)).join(', ')}]`,
    `tags: [cuckcode, progetto/${slug}]`,
    `aggiornato: ${date}`,
    '---',
    `# ${p.name}`,
    '',
    `> Hub del progetto, generato da cuckCoDe. Torna a ${pathLink(MEMORY_MOC_REL, 'cuckCoDe')}. ${p.chatCount} chat${p.summary ? ` · ${squashLine(p.summary, 240)}` : ''}`,
    '',
    `## ${HUB_SECTION}`,
    '',
    EDIT_HELP,
    '',
    ...renderGroups(i.facts, ids, 3),
    ...renderVerifiedCommands(p.verifiedCommands),
    ...section('Decisioni', 'Decisions', byFm),
    ...section('Goal', 'Goals', byFm),
    ...section('Piani', 'Plans', byFm),
    ...section('Fix', 'Fixes', byFm),
    ...section('Sessioni', 'Sessions', (n) => noteBelongsToProject(n.frontmatter, p.name, i.hubName) || n.path.split('/').pop()!.includes(slug)),
  ];
  const chats = i.chats.slice(0, HUB_CHATS);
  if (chats.length) {
    lines.push('## Chat recenti', '');
    for (const c of chats) {
      const fails = c.failedAttempts?.length ? ` · _errori: ${squashLine(c.failedAttempts[0], 90)}_` : '';
      lines.push(`- \`${new Date(c.updatedAt).toISOString().slice(0, 10)}\` **${c.title}** (\`${c.chatId}\`) — ${c.summary}${fails}`);
    }
    lines.push('');
  }
  const used = Object.entries(p.vaultNotes ?? {})
    .filter(([rel]) => !index || index.notes.has(rel))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, HUB_VAULT_NOTES);
  if (used.length) {
    lines.push('## Note del vault usate', '', ...used.map(([rel]) => `- ${pathLink(rel, title(rel))}`), '');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

// ---------------------------------------------------------------- map of content
export interface MocInput {
  projects: ReadonlyArray<{ name: string; hubName: string }>;
  /** Vault paths of the area MOCs (`00 - *`) used by any project. */
  areaMocs: readonly string[];
}

export function renderMoc(i: MocInput, index: NotesIndexView | null, date: string): string {
  const title = (rel: string) => index?.notes.get(rel)?.title ?? rel.split('/').pop()!.replace(/\.(md|canvas)$/i, '');
  const lines: string[] = [
    '---',
    'tipo: moc',
    'tags: [cuckcode]',
    `aggiornato: ${date}`,
    '---',
    '# 00 - cuckCoDe',
    '',
    '> Mappa della memoria di cuckCoDe. Le note qui sotto sono generate dall’app; le righe di fatti in Preferenze e negli hub dei progetti le puoi modificare tu.',
    '',
    '## Memoria',
    '',
    `- ${pathLink(MEMORY_PREFS_REL, 'Preferenze')}`,
    '',
  ];
  if (i.projects.length) {
    lines.push('## Progetti', '');
    for (const p of [...i.projects].sort((a, b) => (a.hubName < b.hubName ? -1 : a.hubName > b.hubName ? 1 : 0))) {
      lines.push(`- ${pathLink(hubRel(p.hubName), p.name)}`);
    }
    lines.push('');
  }
  for (const [heading, dir] of [['Decisioni recenti', 'Decisions'], ['Goal', 'Goals'], ['Piani', 'Plans']] as const) {
    const notes = recentNotes(index, dir, () => true, MOC_RECENT);
    if (notes.length) lines.push(`## ${heading}`, '', ...notes.map((n) => `- ${pathLink(n.path, n.title)}`), '');
  }
  const mapNote = index ? [...index.notes.values()].find((n) => n.path.replace(/\.(md|canvas)$/i, '').split('/').pop()!.toLowerCase() === MAP_NOTE_TITLE.toLowerCase()) : undefined;
  const areas = [...new Set(i.areaMocs)].filter((rel) => !index || index.notes.has(rel)).sort();
  if (mapNote || areas.length) {
    lines.push('## Mappe del vault', '');
    if (mapNote) lines.push(`- ${pathLink(mapNote.path, mapNote.title)}`);
    for (const rel of areas) if (rel !== mapNote?.path) lines.push(`- ${pathLink(rel, title(rel))}`);
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

// ---------------------------------------------------------------- read-back (Obsidian -> memory)
export interface ParsedFactLine {
  blockId: string | null;
  text: string;
  category: MemoryCategory | null;
  /** Group heading the line sits under (null: before the first group heading). */
  group: MemorySource | null;
}

export type ParseResult = { ok: true; lines: ParsedFactLine[] } | { ok: false; reason: 'empty' | 'missing-heading' };

function groupOfHeading(text: string): MemorySource | null {
  const t = text.trim().toLowerCase();
  return GROUP_ORDER.find((g) => GROUP_HEADINGS[g].toLowerCase() === t) ?? null;
}

function parseBullet(raw: string): Omit<ParsedFactLine, 'group'> | null {
  let rest = raw.slice(2).trim();
  let blockId: string | null = null;
  const idm = /\s\^(m-[0-9a-f]{8})$/.exec(` ${rest}`);
  if (idm) {
    blockId = idm[1];
    rest = rest.slice(0, rest.length - idm[1].length - 1).trimEnd();
  }
  let category: MemoryCategory | null = null;
  const cm = /^\*\*\[([a-z]+)\]\*\*\s+/.exec(rest);
  if (cm && isMemoryCategory(cm[1])) {
    category = cm[1];
    rest = rest.slice(cm[0].length);
  }
  const text = squashLine(rest);
  return text ? { blockId, text, category } : null;
}

/**
 * Extracts the user-editable fact bullets of a managed note. `prefs`: whole body, groups are `##`. `hub`: only the
 * `## Memoria del progetto` section, groups are `###`. A truncated/half-synced file (empty, or a missing heading) is `ok: false`:
 * the caller must then change nothing.
 */
export function parseEditable(text: string, kind: 'prefs' | 'hub'): ParseResult {
  const src = normalizeEol(text).replace(/^﻿/, '');
  if (src.trim() === '') return { ok: false, reason: 'empty' };
  const fm = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(src);
  const body = fm ? src.slice(fm[0].length) : src;
  const groupLevel = kind === 'prefs' ? 2 : 3;
  const found = new Set<MemorySource>();
  let sectionSeen = kind === 'prefs';
  let inSection = kind === 'prefs';
  let group: MemorySource | null | 'ignored' = null;
  let fence = false;
  const lines: ParsedFactLine[] = [];
  for (const line of body.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = h[1].length;
      if (kind === 'hub') {
        if (level <= 2) {
          inSection = level === 2 && h[2].trim().toLowerCase() === HUB_SECTION.toLowerCase();
          if (inSection) sectionSeen = true;
          group = null;
          continue;
        }
      }
      if (!inSection) continue;
      const g = level === groupLevel ? groupOfHeading(h[2]) : null;
      if (g) {
        found.add(g);
        group = g;
      } else if (level <= groupLevel) group = 'ignored';
      continue;
    }
    if (!inSection || group === 'ignored' || !line.startsWith('- ')) continue;
    const b = parseBullet(line);
    if (b) lines.push({ ...b, group });
  }
  if (!sectionSeen || found.size !== GROUP_ORDER.length) return { ok: false, reason: 'missing-heading' };
  return { ok: true, lines };
}

export interface IngestPlan {
  deletes: string[];
  updates: Array<{ id: string; text?: string; category?: MemoryCategory; source?: MemorySource }>;
  adds: Array<{ text: string; category: MemoryCategory; source: MemorySource }>;
}

/** Block ids of the facts a note shows (superseded ones are not rendered). */
export function renderedBlockIds(facts: readonly MemoryFact[]): string[] {
  const ids = assignBlockIds(facts);
  return facts.filter((f) => !f.superseded).map((f) => ids.get(f.id)!).sort();
}

/**
 * Diffs the parsed bullets of one note against the facts of its scope. Only facts that were IN the note the app last wrote
 * (`writtenIds`) can be deleted by a missing line: a fact added by the app since then was never shown, so its absence means nothing.
 */
export function planIngest(
  lines: readonly ParsedFactLine[],
  scopeFacts: readonly MemoryFact[],
  defaultCategory: MemoryCategory,
  writtenIds: readonly string[],
): IngestPlan {
  const ids = assignBlockIds(scopeFacts);
  const byBlock = new Map<string, MemoryFact>();
  for (const f of scopeFacts) byBlock.set(ids.get(f.id)!, f);
  const seen = new Set<string>();
  const plan: IngestPlan = { deletes: [], updates: [], adds: [] };
  for (const l of lines) {
    const fact = l.blockId ? byBlock.get(l.blockId) : undefined;
    if (fact && !seen.has(fact.id)) {
      seen.add(fact.id);
      const u: IngestPlan['updates'][number] = { id: fact.id };
      if (l.text !== fact.text) {
        u.text = l.text;
        u.source = 'user';
      } else if (l.group === 'user' && sourceOf(fact) !== 'user') u.source = 'user';
      else if (l.group === 'verified' && sourceOf(fact) === 'model') u.source = 'user';
      if (l.category && l.category !== fact.category) u.category = l.category;
      if (u.text !== undefined || u.category !== undefined || u.source !== undefined) plan.updates.push(u);
    } else {
      // Unknown block id in the model group stays unverified; every other new line is written by the user.
      const source: MemorySource = l.blockId && l.group === 'model' ? 'model' : 'user';
      plan.adds.push({ text: l.text, category: l.category ?? defaultCategory, source });
    }
  }
  const written = new Set(writtenIds);
  plan.deletes = scopeFacts.filter((f) => !f.superseded && !seen.has(f.id) && written.has(ids.get(f.id)!)).map((f) => f.id);
  return plan;
}
