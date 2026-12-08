// Hybrid ranking (pure): score = BM25(section) x areaBoost x stackBoost + graphBoost (1-hop), mandatory notes +30%.
import type { VaultArea } from '../../shared/types';
import { tokenize } from './bm25';
import type { IndexedNote, IndexedSection, VaultIndex } from './indexer';

export const AREA_BOOST = 1.35;
export const STACK_BOOST = 1.2;
export const GRAPH_BOOST = 0.25;
export const MANDATORY_BOOST = 1.3;
const CANDIDATES = 120;
const QUERY_TOKEN_CAP = 48;

export interface RankOptions {
  query: string;
  /** Areas detected for the turn. */
  areas: readonly VaultArea[];
  /** Lowercase stack terms (react, typescript, ...). */
  stack?: readonly string[];
  /** Vault-relative note paths excluded by the user: never returned. */
  excluded?: ReadonlySet<string>;
  /** `mandatoryNotes` of vault-context.cjs brief: +30%. */
  mandatory?: ReadonlySet<string>;
  /** Restrict to a single area (vault_search area argument). */
  onlyArea?: VaultArea;
  /** Never return notes under these path prefixes (e.g. session archives). */
  excludePrefixes?: readonly string[];
  limit?: number;
}

export interface RankedSection {
  section: IndexedSection;
  note: IndexedNote;
  score: number;
  bm25: number;
  reasons: string[];
}

export function queryTokens(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tokenize(query)) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= QUERY_TOKEN_CAP) break;
  }
  return out;
}

function mentionsStack(text: string, stack: readonly string[]): boolean {
  if (stack.length === 0) return false;
  const low = text.toLowerCase();
  return stack.some((s) => low.includes(s));
}

export function rankSections(index: VaultIndex, o: RankOptions): RankedSection[] {
  const tokens = queryTokens(o.query);
  if (tokens.length === 0) return [];
  const excluded = o.excluded ?? new Set<string>();
  const areaSet = new Set<VaultArea>(o.areas);
  const stack = o.stack ?? [];
  const accept = (uid: number): boolean => {
    const s = index.getSection(uid);
    if (!s) return false;
    if (excluded.has(s.notePath)) return false;
    if (o.excludePrefixes?.some((p) => s.notePath.startsWith(p))) return false;
    if (o.onlyArea && index.notes.get(s.notePath)?.area !== o.onlyArea) return false;
    return true;
  };
  const hits = index.bm25.search(tokens, { limit: CANDIDATES, accept });

  const ranked: RankedSection[] = [];
  for (const h of hits) {
    const section = index.getSection(h.id);
    if (!section) continue;
    const note = index.notes.get(section.notePath);
    if (!note) continue;
    let score = h.score;
    const reasons = ['BM25'];
    if (areaSet.has(note.area)) {
      score *= AREA_BOOST;
      reasons.push(`area ${note.area}`);
    }
    if (mentionsStack(section.text, stack)) {
      score *= STACK_BOOST;
      reasons.push('stack');
    }
    if (o.mandatory?.has(note.path)) {
      score *= MANDATORY_BOOST;
      reasons.push('nota obbligatoria');
    }
    ranked.push({ section, note, score, bm25: h.score, reasons });
  }
  ranked.sort((a, b) => b.score - a.score);

  // graph boost (1 hop): linkers = top-5 notes + MOC notes of the detected areas
  const bestByNote = new Map<string, number>();
  for (const r of ranked) if (!bestByNote.has(r.note.path)) bestByNote.set(r.note.path, r.score);
  const topScore = ranked[0]?.score ?? 0;
  const linkerScore = new Map<string, number>();
  const topNotes = [...bestByNote.entries()].slice(0, 5);
  for (const [p, s] of topNotes) linkerScore.set(p, s);
  for (const n of index.notes.values()) {
    if (!n.isMoc || !areaSet.has(n.area) || excluded.has(n.path)) continue;
    const own = bestByNote.get(n.path) ?? 0;
    linkerScore.set(n.path, Math.max(linkerScore.get(n.path) ?? 0, own, topScore * 0.5));
  }
  const boostFor = new Map<string, { value: number; from: string }>();
  for (const [linker, s] of linkerScore) {
    for (const target of index.graph.outLinks(linker)) {
      const v = GRAPH_BOOST * s;
      const prev = boostFor.get(target);
      if (!prev || v > prev.value) boostFor.set(target, { value: v, from: linker });
    }
  }
  for (const r of ranked) {
    const b = boostFor.get(r.note.path);
    if (b) {
      r.score += b.value;
      r.reasons.push(index.notes.get(b.from)?.isMoc ? 'link da MOC' : 'link da nota top');
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return o.limit ? ranked.slice(0, o.limit) : ranked;
}
