// Hybrid ranking (pure): score = BM25(section) x areaBoost x stackBoost + graphBoost (1-hop), mandatory notes +30%.
import type { VaultArea } from '../../shared/types';
import { tokenize } from './bm25';
import { reciprocalRankFusion } from './embeddings';
import type { IndexedNote, IndexedSection, VaultIndex } from './indexer';
import { semanticSections } from './semantic-sections';

export const AREA_BOOST = 1.35;
export const STACK_BOOST = 1.2;
export const GRAPH_BOOST = 0.25;
export const MANDATORY_BOOST = 1.3;
export const RRF_K = 60;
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
  /**
   * Semantic hits (cosine-ordered, already filtered by the model's relevance floor). With hits, the BM25 candidates and these are fused
   * with RRF before the boosts; without them (undefined / empty) the result is exactly the BM25 ranking.
   */
  semantic?: readonly { sectionId: string; cosine: number }[];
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

interface Candidate {
  uid: number;
  bm25: number;
  /** Score before the boosts: the BM25 score, or (with semantic hits) the fused RRF score on the BM25 scale. */
  base: number;
  reasons: string[];
}

/**
 * RRF (k = 60) over the BM25 list and the semantic list, top CANDIDATES. The fused score is rescaled so the best candidate keeps the best
 * BM25 score: the boosts and the additive graph boost keep their meaning. A section found only semantically is tagged `semantica`.
 */
function fuseCandidates(
  index: VaultIndex,
  hits: readonly { id: number; score: number }[],
  semantic: readonly { sectionId: string; cosine: number }[],
  accept: (uid: number) => boolean,
): Candidate[] {
  const byKey = new Map<string, number>();
  for (const s of semanticSections(index)) byKey.set(s.key, s.section.uid);
  const semUids: number[] = [];
  const seen = new Set<number>();
  for (const h of [...semantic].sort((a, b) => b.cosine - a.cosine)) {
    const uid = byKey.get(h.sectionId);
    if (uid === undefined || seen.has(uid) || !accept(uid)) continue;
    seen.add(uid);
    semUids.push(uid);
    if (semUids.length >= CANDIDATES) break;
  }
  const bm25Of = new Map(hits.map((h) => [h.id, h.score]));
  const scores = reciprocalRankFusion([hits.map((h) => String(h.id)), semUids.map(String)], RRF_K);
  const order = [...scores.entries()].sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0])).slice(0, CANDIDATES);
  const top = order[0]?.[1] ?? 0;
  const scale = (hits[0]?.score ?? 1) / (top || 1);
  const semSet = new Set(semUids);
  return order.map(([key, rrf]) => {
    const uid = Number(key);
    const inBm25 = bm25Of.has(uid);
    const inSem = semSet.has(uid);
    return { uid, bm25: bm25Of.get(uid) ?? 0, base: rrf * scale, reasons: [...(inBm25 ? ['BM25'] : []), ...(inSem ? ['semantica'] : [])] };
  });
}

export function rankSections(index: VaultIndex, o: RankOptions): RankedSection[] {
  const tokens = queryTokens(o.query);
  const semantic = o.semantic ?? [];
  if (tokens.length === 0 && semantic.length === 0) return [];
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
  const hits = tokens.length > 0 ? index.bm25.search(tokens, { limit: CANDIDATES, accept }) : [];

  const candidates: Candidate[] =
    semantic.length > 0 ? fuseCandidates(index, hits, semantic, accept) : hits.map((h) => ({ uid: h.id, bm25: h.score, base: h.score, reasons: ['BM25'] }));

  const ranked: RankedSection[] = [];
  for (const c of candidates) {
    const section = index.getSection(c.uid);
    if (!section) continue;
    const note = index.notes.get(section.notePath);
    if (!note) continue;
    let score = c.base;
    const reasons = [...c.reasons];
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
    ranked.push({ section, note, score, bm25: c.bm25, reasons });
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
