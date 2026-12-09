// Adaptive thinking decision (per turn and per step) + inline <think> / <tool_call> stream splitting (pure).
import type { Mode, ThinkSetting } from '../../shared/types';
import { DEEP_REASONING_BUDGET, LEAN_REASONING_BUDGET } from './sampling';

const COMPLEXITY_RE = /architettur|refactor|progett|perch[eé]|\brace\b|deadlock|ottimizz|algoritm|sicurezz|migrazion/i;
export const LONG_MESSAGE_CHARS = 600;

export interface ThinkInput {
  think: ThinkSetting;
  mode: Mode;
  message: string;
  /** Goal cycle number (1-based) when running inside the /goal loop. */
  goalCycle?: number | null;
  /** true for the mandatory audit turn of /goal. */
  isAudit?: boolean;
}

export function decideThinking(input: ThinkInput): boolean {
  if (input.think === 'on') return true;
  if (input.think === 'off') return false;
  switch (input.mode) {
    case 'boost':
    case 'debug':
    case 'plan':
    case 'no-question':
      return true;
    case 'goal':
      return input.isAudit === true || input.goalCycle === 1;
    default:
      return input.message.length > LONG_MESSAGE_CHARS || COMPLEXITY_RE.test(input.message);
  }
}

// ---------------------------------------------------------------- per-step (phase) thinking
/** Modes whose every step deserves full reasoning. */
const DEEP_MODES: ReadonlySet<Mode> = new Set<Mode>(['boost', 'debug', 'plan']);

/** What happened in the previous step of the SAME turn. */
export interface StepSignals {
  /** 0-based index of the generation inside the current turn. */
  step: number;
  /** The previous tool round read code (read_file on a code file or an explorer report) and edited nothing: next comes the edit. */
  afterCodeRead?: boolean;
  /** The previous tool round failed (tool error, failing or timed-out command, syntax diagnostics errors). */
  afterFailure?: boolean;
  /** The previous generation hit max_tokens. */
  afterTruncation?: boolean;
}

export type StepDepth = 'deep' | 'lean';
export type StepReason = 'off' | 'lean' | 'mode' | 'audit' | 'error' | 'pre-edit' | 'truncated' | 'turn-start';

export interface StepThinking {
  thinking: boolean;
  /** Optional explicit max_tokens cap; undefined lets the step use the full free context window (`nCtx`). */
  maxTokens?: number;
  /**
   * Soft `<think>` budget (tokens) for this step: DEEP_REASONING_BUDGET on critical steps, LEAN_REASONING_BUDGET on
   * mechanical thinking steps; undefined when the step does not think.
   */
  reasoningBudget?: number;
  depth: StepDepth;
  reason: StepReason;
}

function deepReason(input: ThinkInput, s: StepSignals): StepReason | null {
  if (DEEP_MODES.has(input.mode)) return 'mode';
  if (input.isAudit === true) return 'audit';
  if (s.afterFailure) return 'error';
  if (s.afterCodeRead) return 'pre-edit';
  if (s.afterTruncation) return 'truncated';
  if (s.step === 0 && (input.think === 'on' || decideThinking(input))) return 'turn-start';
  return null;
}

/**
 * Phase-adaptive thinking for ONE generation step. `off` never thinks. Critical steps (turn start, debug/plan/boost,
 * /goal audit, right after an error, after reading code before editing, after a truncation) get deep thinking with a
 * soft budget of DEEP_REASONING_BUDGET tokens; mechanical steps stay lean (`thinking: true` + LEAN_REASONING_BUDGET
 * with `on`, `thinking: false` with `auto`). No artificial per-step max_tokens cap is applied: generation can use the
 * full free `nCtx` window while the soft budget and the streaming loop guard stop runaway reasoning.
 */
export function decideStepThinking(input: ThinkInput, s: StepSignals): StepThinking {
  if (input.think === 'off') return { thinking: false, depth: 'lean', reason: 'off' };
  const reason = deepReason(input, s);
  if (reason) return { thinking: true, reasoningBudget: DEEP_REASONING_BUDGET, depth: 'deep', reason };
  if (input.think === 'on') return { thinking: true, reasoningBudget: LEAN_REASONING_BUDGET, depth: 'lean', reason: 'lean' };
  return { thinking: false, depth: 'lean', reason: 'lean' };
}

// ---------------------------------------------------------------- stream splitter
const OPEN_THINK = '<think>';
const CLOSE_THINK = '</think>';
const OPEN_CALL = '<tool_call>';
const CLOSE_CALL = '</tool_call>';

export interface SplitChunk {
  text: string;
  reasoning: string;
}

/** Length of the longest suffix of `buf` that is a proper prefix of `tag` (held back until disambiguated). */
function partialSuffix(buf: string, tag: string): number {
  const max = Math.min(buf.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(buf.slice(buf.length - n))) return n;
  }
  return 0;
}

/**
 * Incremental splitter. Moves inline `<think>…</think>` to the reasoning channel and, with
 * `hideToolCalls`, swallows `<tool_call>…</tool_call>` blocks from the visible text.
 * Tags split across chunks are handled by holding back an ambiguous suffix.
 */
export class StreamSplitter {
  private buf = '';
  private mode: 'text' | 'think' | 'call' = 'text';

  constructor(private readonly hideToolCalls = false) {}

  push(chunk: string): SplitChunk {
    this.buf += chunk;
    return this.drain(false);
  }

  flush(): SplitChunk {
    return this.drain(true);
  }

  private drain(final: boolean): SplitChunk {
    let text = '';
    let reasoning = '';
    for (;;) {
      if (this.mode === 'text') {
        const ti = this.buf.indexOf(OPEN_THINK);
        const ci = this.hideToolCalls ? this.buf.indexOf(OPEN_CALL) : -1;
        const hasT = ti >= 0;
        const hasC = ci >= 0;
        if (hasT && (!hasC || ti < ci)) {
          text += this.buf.slice(0, ti);
          this.buf = this.buf.slice(ti + OPEN_THINK.length);
          this.mode = 'think';
          continue;
        }
        if (hasC) {
          text += this.buf.slice(0, ci);
          this.buf = this.buf.slice(ci + OPEN_CALL.length);
          this.mode = 'call';
          continue;
        }
        const hold = final ? 0 : Math.max(partialSuffix(this.buf, OPEN_THINK), this.hideToolCalls ? partialSuffix(this.buf, OPEN_CALL) : 0);
        text += this.buf.slice(0, this.buf.length - hold);
        this.buf = this.buf.slice(this.buf.length - hold);
        break;
      }
      const closeTag = this.mode === 'think' ? CLOSE_THINK : CLOSE_CALL;
      const idx = this.buf.indexOf(closeTag);
      if (idx >= 0) {
        if (this.mode === 'think') reasoning += this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + closeTag.length);
        this.mode = 'text';
        continue;
      }
      const hold = final ? 0 : partialSuffix(this.buf, closeTag);
      if (this.mode === 'think') reasoning += this.buf.slice(0, this.buf.length - hold);
      this.buf = this.buf.slice(this.buf.length - hold);
      break;
    }
    return { text, reasoning };
  }
}

/** Non-streaming helper: separates inline <think> blocks from the answer. */
export function splitThink(content: string): { text: string; reasoning: string } {
  const splitter = new StreamSplitter(false);
  const a = splitter.push(content);
  const b = splitter.flush();
  return { text: (a.text + b.text).trim(), reasoning: (a.reasoning + b.reasoning).trim() };
}
