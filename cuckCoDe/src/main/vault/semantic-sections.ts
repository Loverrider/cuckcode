// Which vault sections are embedded, under which key and with which text. Shared by the embedding sync and the ranker so
// a hit key always resolves to the same section.
import type { IndexedSection, VaultIndex } from './indexer';

/** The app's own notes (memory, fixes, sessions) are never part of the semantic index. */
export const SEMANTIC_EXCLUDED_PREFIX = '_cuckCoDe/';

export interface SemanticSection {
  /** Section id ("path#heading"); a repeated heading inside one note gets a "~2", "~3"... suffix. */
  key: string;
  section: IndexedSection;
  /** Embedding input before the profile docPrefix: `${title} — ${heading}\n${text}` (same as scripts/eval/vault-retrieval.ts). */
  text: string;
}

export function semanticSections(index: VaultIndex): SemanticSection[] {
  const out: SemanticSection[] = [];
  const used = new Set<string>();
  for (const note of index.notes.values()) {
    if (note.path.startsWith(SEMANTIC_EXCLUDED_PREFIX)) continue;
    for (const s of note.sections) {
      if (!s.text.trim()) continue;
      let key = s.id;
      for (let n = 2; used.has(key); n++) key = `${s.id}~${n}`;
      used.add(key);
      const head = s.heading ? `${note.title} — ${s.heading}` : note.title;
      out.push({ key, section: s, text: `${head}\n${s.text}` });
    }
  }
  return out;
}
