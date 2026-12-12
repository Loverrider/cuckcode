// One-time repair of the app's own lesson notes: versions before the path-form links wrote `[[Title]]` links that may
// not resolve (a section title, an unsaved draft, the removed Memory.md mirror). They show as ghost nodes in the
// Obsidian graph and point a reader at notes that do not exist. Only `_cuckCoDe/Fixes|Decisions/*.md` are touched.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { writeFileDurable } from '../util/durable-write';
import type { VaultIndex } from './indexer';
import { LEGACY_MEMORY_REL, assertVaultWritable } from './vault-paths';
import { yamlList } from './writeback';

const LESSON_NOTE = /^_cuckCoDe\/(Fixes|Decisions)\/[^/]+\.md$/;
const LINK = /(!?)\[\[([^\]\n]+?)\]\]/g;

const linkTarget = (inner: string): string => inner.split('|')[0].split('#')[0].trim();
const linkLabel = (inner: string): string => (inner.split('|')[1] ?? linkTarget(inner)).trim();

/**
 * Pure: the note text with every unresolved wikilink removed — dropped from the `links:` frontmatter list and from
 * list lines that hold only that link, turned into plain text elsewhere. null when nothing changes.
 */
export function repairLinksText(raw: string, resolves: (target: string) => boolean): string | null {
  // path-form links into _cuckCoDe/ (project hub, plans) point at notes the app itself generates, maybe later: kept
  const broken = (inner: string): boolean => {
    const t = linkTarget(inner);
    return t !== '' && !/^_cuckCoDe\//i.test(t) && !resolves(t);
  };
  let found = false;
  for (const m of raw.matchAll(LINK)) if (!m[1] && broken(m[2])) found = true;
  if (!found) return null;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let inFrontmatter = lines[0] === '---';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFrontmatter && i > 0 && line === '---') inFrontmatter = false;
    if (inFrontmatter && /^links:\s*\[/.test(line)) {
      try {
        const list = JSON.parse(line.replace(/^links:\s*/, '')) as unknown;
        if (Array.isArray(list)) {
          const kept = list.filter((x): x is string => typeof x === 'string' && !(/^\[\[[^\]]+\]\]$/.test(x) && broken(x.slice(2, -2))));
          out.push(`links: ${yamlList(kept)}`);
          continue;
        }
      } catch {
        /* not a one-line list: handled as plain text below */
      }
    }
    const only = /^\s*-\s*\[\[([^\]\n]+?)\]\]\s*$/.exec(line);
    if (only && broken(only[1])) continue;
    out.push(line.replace(LINK, (all, bang: string, inner: string) => (!bang && broken(inner) ? linkLabel(inner) : all)));
  }
  // a "## Collegamenti" section left empty says so, like a freshly written note
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== '## Collegamenti') continue;
    let j = i + 1;
    while (j < out.length && out[j].trim() === '') j++;
    if (j >= out.length || /^#{1,6} /.test(out[j])) out.splice(i + 1, 0, '- (nessuno)');
  }
  return out.join(eol);
}

/** Rewrites the lesson notes of `index` that hold unresolved links. Returns the vault-relative paths rewritten. */
export async function repairLessonLinks(root: string, index: VaultIndex): Promise<string[]> {
  const resolves = (from: string) => (target: string): boolean => {
    const r = index.resolveLink(target, from);
    return r !== null && r !== LEGACY_MEMORY_REL;
  };
  const changed: string[] = [];
  for (const rel of [...index.notes.keys()].filter((p) => LESSON_NOTE.test(p)).sort()) {
    const abs = path.join(path.resolve(root), ...rel.split('/'));
    const raw = await fsp.readFile(abs, 'utf8').catch(() => null);
    if (raw === null) continue;
    const next = repairLinksText(raw, resolves(rel));
    if (next === null) continue;
    assertVaultWritable(root, abs);
    await writeFileDurable(abs, next);
    changed.push(rel);
  }
  return changed;
}
