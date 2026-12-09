// Streaming degenerate repetition / loop detector (pure, O(1) amortized per chunk).
// Lets the model think and write freely up to nCtx while aborting genuine stuck loops quickly —
// including long multi-paragraph cycles (period up to ~8 KB), paraphrased circular reasoning doubts,
// and runaway non-repeating reasoning monologues (reasoning-only safety cap).

export type LoopChannel = 'reasoning' | 'content' | 'tool_calls';

export type LoopReason = 'tail-cycle' | 'reasoning-stall' | 'reasoning-fuzzy-loop' | 'reasoning-cap';

export interface LoopHit {
  channel: LoopChannel;
  reason: LoopReason;
}

export interface StreamLoopGuardOptions {
  /** Hard reasoning-only ceiling in chars (never applied to content or tool_calls). Default: REASONING_CAP_CHARS. */
  reasoningCapChars?: number;
}

/** Generous reasoning-only safety backstop (~13–15k tokens of pure reasoning) for external servers without --reasoning-budget. */
export const REASONING_CAP_CHARS = 52_000;

const REASONING_WINDOW = 16384;
const OUTPUT_WINDOW = 12288;
const CHECK_STRIDE = 128;
const FUZZY_CHECK_STRIDE = 512;
const FUZZY_LOCAL_WINDOW = 10240;
const ANCHOR_LEN = 32;

const FUZZY_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were', 'have', 'has', 'had', 'not', 'but',
  'can', 'will', 'would', 'should', 'could', 'let', 'just', 'also', 'then', 'than', 'into', 'onto', 'about',
  'when', 'what', 'where', 'which', 'while', 'there', 'here', 'their', 'they', 'them',
  'che', 'per', 'con', 'una', 'uno', 'del', 'dei', 'della', 'delle', 'degli', 'dell', 'nel', 'nella', 'nei',
  'nell', 'non', 'gli', 'alla', 'all', 'dalla', 'dall', 'sull', 'come', 'anche', 'solo', 'sono', 'essere',
  'devo', 'forse', 'oppure', 'prima', 'bene',
]);

function countAlnum(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c >= 192) n++;
  }
  return n;
}

interface CycleRule {
  minPeriod: number;
  maxPeriod: number;
  minRepeats: number;
  minAlnum: number;
}

const REASONING_CYCLE_RULES: readonly CycleRule[] = [
  { minPeriod: 300, maxPeriod: 8000, minRepeats: 2, minAlnum: 80 },
  { minPeriod: 80, maxPeriod: 299, minRepeats: 3, minAlnum: 24 },
  { minPeriod: 32, maxPeriod: 79, minRepeats: 4, minAlnum: 12 },
];

const OUTPUT_CYCLE_RULES: readonly CycleRule[] = [
  { minPeriod: 400, maxPeriod: 4000, minRepeats: 3, minAlnum: 100 },
  { minPeriod: 120, maxPeriod: 399, minRepeats: 4, minAlnum: 32 },
  { minPeriod: 48, maxPeriod: 119, minRepeats: 5, minAlnum: 16 },
];

/**
 * Anchor-indexed tail cycle search: uses the last 32 chars as a fast anchor with `lastIndexOf`
 * so even multi-paragraph cycles (e.g. 2.5 KB repeating blocks) are detected in microseconds.
 */
function hasTailCycle(buf: string, rules: readonly CycleRule[]): boolean {
  const len = buf.length;
  if (len < ANCHOR_LEN * 2) return false;
  const anchorStart = len - ANCHOR_LEN;
  const anchor = buf.slice(anchorStart);
  if (countAlnum(anchor) < 6) return false;

  const maxPeriod = rules[0].maxPeriod;
  const minPeriod = rules[rules.length - 1].minPeriod;
  const minPos = Math.max(0, anchorStart - maxPeriod);

  let pos = buf.lastIndexOf(anchor, anchorStart - minPeriod);
  let probes = 0;
  while (pos >= minPos && probes < 24) {
    probes++;
    const period = anchorStart - pos;
    const rule = rules.find((r) => period >= r.minPeriod && period <= r.maxPeriod);
    if (rule && len >= period * rule.minRepeats) {
      const unitStart = len - period;
      const unit = buf.slice(unitStart);
      let matched = true;
      for (let r = 1; r < rule.minRepeats; r++) {
        const prev = unitStart - r * period;
        if (buf.slice(prev, prev + period) !== unit) {
          matched = false;
          break;
        }
      }
      if (matched && countAlnum(unit) >= rule.minAlnum) return true;
    }
    if (pos === 0) break;
    pos = buf.lastIndexOf(anchor, pos - 1);
  }
  return false;
}

/**
 * Detects circular hesitation or repeating paragraphs inside reasoning streams (even when a model
 * paraphrases slightly between cycles so the tail isn't byte-for-byte periodic).
 * Never applied to code or tool_calls.
 */
function hasReasoningStall(buf: string, totalReasoningChars: number): boolean {
  if (totalReasoningChars < 4000 || buf.length < 2400) return false;

  // 1. Repeated substantial paragraph/block (>= 100 chars) appearing >= 3 times within the 16 KB window.
  const paraCounts = new Map<string, number>();
  for (const raw of buf.split(/\r?\n\s*\r?\n+/)) {
    const norm = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (norm.length < 100 || countAlnum(norm) < 60) continue;
    const next = (paraCounts.get(norm) ?? 0) + 1;
    if (next >= 3) return true;
    paraCounts.set(norm, next);
  }

  // 2. Repeated substantial sentence/line (>= 36 chars) appearing >= 5 times within the 16 KB window.
  if (totalReasoningChars < 6000) return false;
  const segCounts = new Map<string, number>();
  for (const raw of buf.split(/(?:\r?\n+|(?<=[.!?])\s+)/)) {
    const norm = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (norm.length < 36 || countAlnum(norm) < 20) continue;
    const next = (segCounts.get(norm) ?? 0) + 1;
    if (next >= 5) return true;
    segCounts.set(norm, next);
  }
  return false;
}

interface FuzzyBlock {
  uni: Set<string>;
  bi: Set<string>;
  ids: Set<string>;
}

function tokenizeAll(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9_\u00c0-\u024f]+/g) ?? [];
}

function contentTokens(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (w.length >= 3 && !FUZZY_STOPWORDS.has(w)) out.push(w);
  }
  return out;
}

function idNumTokens(raw: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    if (/[0-9_]/.test(raw[i])) set.add(raw[i]);
  }
  return set;
}

function wordBigrams(tokens: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    set.add(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return set;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const x of small) {
    if (big.has(x)) inter++;
  }
  return inter / (a.size + b.size - inter);
}

function extractFuzzyBlocks(buf: string): string[] {
  const blocks: string[] = [];
  for (const raw of buf.split(/\r?\n\s*\r?\n+/)) {
    const trimmed = raw.trim();
    if (trimmed.length < 100) continue;
    if (trimmed.length <= 450) {
      blocks.push(trimmed);
    } else {
      let acc = '';
      for (const seg of trimmed.split(/(?:\r?\n+|(?<=[.!?])\s+)/)) {
        const st = seg.trim();
        if (!st) continue;
        if (st.length >= 90) {
          if (acc.length >= 100) blocks.push(acc);
          acc = '';
          blocks.push(st);
          continue;
        }
        acc = acc ? `${acc} ${st}` : st;
        if (acc.length >= 130) {
          blocks.push(acc);
          acc = '';
        }
      }
      if (acc.length >= 100) blocks.push(acc);
    }
  }
  return blocks.slice(-24);
}

function isNearDuplicateBlock(a: FuzzyBlock, b: FuzzyBlock): boolean {
  // Structured enumerations (e.g. "Step 1: ... #1" vs "Step 2: ... #2", or "Header #1: S_1 @ 0x08")
  // share template phrasing but carry distinct numeric/identifier tokens: require >= 50% overlap.
  if (a.ids.size >= 1 && b.ids.size >= 1 && jaccard(a.ids, b.ids) < 0.5) return false;
  const bj = jaccard(a.bi, b.bi);
  const uj = jaccard(a.uni, b.uni);
  return (bj >= 0.45 && uj >= 0.55) || (uj >= 0.62 && bj >= 0.28);
}

/**
 * Detects paraphrased / fuzzy circular reasoning loops (e.g. alternating between 2-3 slightly reworded
 * variants of the same doubt where exact string equality misses the loop).
 * Strictly reasoning-only and throttled by FUZZY_CHECK_STRIDE.
 */
function hasFuzzyReasoningLoop(buf: string, totalReasoningChars: number): boolean {
  if (totalReasoningChars < 5000 || buf.length < 2400) return false;

  const localBuf = buf.length > FUZZY_LOCAL_WINDOW ? buf.slice(buf.length - FUZZY_LOCAL_WINDOW) : buf;
  const blocks = extractFuzzyBlocks(localBuf);
  const items: FuzzyBlock[] = [];
  for (const b of blocks) {
    const raw = tokenizeAll(b);
    const ct = contentTokens(raw);
    if (ct.length < 9) continue;
    const uni = new Set(ct);
    const bi = wordBigrams(ct);
    if (uni.size < 8 || bi.size < 8) continue;
    items.push({ uni, bi, ids: idNumTokens(raw) });
  }

  // 1. Single near-duplicate cluster anchored in the recent tail (last 4 blocks):
  //    - >= 4 members tightly packed within the last 12 blocks (covers 1-, 2-, or 3-variant alternating loops), OR
  //    - >= 5 members anywhere in the 10 KB / 24-block local window.
  if (items.length >= 4) {
    const tailStart = Math.max(0, items.length - 4);
    const tightStart = Math.max(0, items.length - 12);
    for (let i = tailStart; i < items.length; i++) {
      let tightCluster = 1;
      let wideCluster = 1;
      for (let j = 0; j < items.length; j++) {
        if (i !== j && isNearDuplicateBlock(items[i], items[j])) {
          wideCluster++;
          if (j >= tightStart) tightCluster++;
          if (tightCluster >= 4 || wideCluster >= 5) return true;
        }
      }
    }
  }

  // 2. Alternating circular oscillation: >= 5 of the last 6 blocks each near-duplicate an earlier block.
  if (items.length >= 7) {
    let repeatedTail = 0;
    for (let i = items.length - 6; i < items.length; i++) {
      for (let j = 0; j < i; j++) {
        if (isNearDuplicateBlock(items[i], items[j])) {
          repeatedTail++;
          break;
        }
      }
    }
    if (repeatedTail >= 5) return true;
  }

  // 3. Tail vocabulary novelty collapse (catches continuous/boundary-drifting paraphrased monologues).
  if (totalReasoningChars >= 8000 && buf.length >= 8000) {
    const tailStr = buf.slice(-2600);
    const prevStr = buf.slice(Math.max(0, buf.length - 10600), buf.length - 2600);
    const tailRaw = tokenizeAll(tailStr);
    const prevRaw = tokenizeAll(prevStr);
    const tailToks = contentTokens(tailRaw);
    const prevToks = contentTokens(prevRaw);
    if (tailToks.length >= 75 && prevToks.length >= 180) {
      const tailBi = wordBigrams(tailToks);
      const prevBi = wordBigrams(prevToks);
      const tailUni = new Set(tailRaw);
      const prevUni = new Set(prevRaw);
      let newBi = 0;
      let newUni = 0;
      for (const x of tailBi) if (!prevBi.has(x)) newBi++;
      for (const x of tailUni) if (!prevUni.has(x)) newUni++;
      if (newBi / tailBi.size < 0.25 && newUni / tailUni.size < 0.14) return true;
    }
  }

  return false;
}

export class StreamLoopGuard {
  private readonly buffers: Record<LoopChannel, string> = { reasoning: '', content: '', tool_calls: '' };
  private readonly totals: Record<LoopChannel, number> = { reasoning: 0, content: 0, tool_calls: 0 };
  private readonly sinceCheck: Record<LoopChannel, number> = { reasoning: 0, content: 0, tool_calls: 0 };
  private sinceFuzzyCheck = 0;
  private readonly reasoningCapChars: number;
  private hit: LoopHit | null = null;

  constructor(opts: StreamLoopGuardOptions = {}) {
    this.reasoningCapChars = opts.reasoningCapChars ?? REASONING_CAP_CHARS;
  }

  push(channel: LoopChannel, chunk: string): LoopHit | null {
    if (this.hit || !chunk) return this.hit;
    this.totals[channel] += chunk.length;
    this.sinceCheck[channel] += chunk.length;
    if (channel === 'reasoning') this.sinceFuzzyCheck += chunk.length;
    const maxWin = channel === 'reasoning' ? REASONING_WINDOW : OUTPUT_WINDOW;
    let buf = this.buffers[channel] + chunk;
    if (buf.length > maxWin) buf = buf.slice(buf.length - maxWin);
    this.buffers[channel] = buf;

    const hitReasoningCap = channel === 'reasoning' && this.reasoningCapChars > 0 && this.totals.reasoning >= this.reasoningCapChars;
    if (!hitReasoningCap && this.sinceCheck[channel] < CHECK_STRIDE) return null;
    this.sinceCheck[channel] = 0;

    if (channel === 'reasoning') {
      if (hasTailCycle(buf, REASONING_CYCLE_RULES)) {
        this.hit = { channel, reason: 'tail-cycle' };
        return this.hit;
      }
      if (hasReasoningStall(buf, this.totals.reasoning)) {
        this.hit = { channel, reason: 'reasoning-stall' };
        return this.hit;
      }
      if (hitReasoningCap || this.sinceFuzzyCheck >= FUZZY_CHECK_STRIDE) {
        this.sinceFuzzyCheck = 0;
        if (hasFuzzyReasoningLoop(buf, this.totals.reasoning)) {
          this.hit = { channel, reason: 'reasoning-fuzzy-loop' };
          return this.hit;
        }
      }
      if (hitReasoningCap) {
        this.hit = { channel, reason: 'reasoning-cap' };
        return this.hit;
      }
      return null;
    }

    if (hasTailCycle(buf, OUTPUT_CYCLE_RULES)) {
      this.hit = { channel, reason: 'tail-cycle' };
      return this.hit;
    }
    return null;
  }

  detected(): LoopHit | null {
    return this.hit;
  }
}
