// Night shift (/goal non presidiato): pure helpers, no I/O. Deadline parsing, failure classification,
// no-progress watch and the bounded recovery budget. Unit-tested in tests/goal-guard.test.ts.

export type TurnFailureKind = 'connection' | 'loop' | 'json' | 'other';
export type GoalFailureClass = 'connection' | 'loop' | 'other';

/** Hard stop = deadline + this grace (the wrap-up turn may overrun a little before the goal is cut). */
export const HARD_STOP_GRACE_MS = 20 * 60_000;
const MIN_HOURS = 0.25;
const MAX_HOURS = 24;

export interface ParsedGoalArgs {
  text: string;
  /** Epoch ms by which the goal must be wrapped up (null = no deadline). */
  deadline: number | null;
}

const UNTIL_RE = /^--(?:entro|until)\s+(\d{1,2}):(\d{2})(?=\s|$)/i;
const HOURS_RE = /^--(?:ore|hours)\s+(\d+(?:[.,]\d+)?)(?=\s|$)/i;

/**
 * Parses the arguments of `/goal`: leading options only (`--entro HH:MM` / `--until HH:MM`, `--ore N` / `--hours N`),
 * then the objective. An unknown or invalid option stops the parsing and stays part of the text.
 */
export function parseGoalArgs(args: string, now: Date): ParsedGoalArgs {
  let rest = args.trim();
  let deadline: number | null = null;
  for (;;) {
    const until = UNTIL_RE.exec(rest);
    if (until) {
      const h = Number(until[1]);
      const m = Number(until[2]);
      if (h > 23 || m > 59) break;
      const target = new Date(now.getTime());
      target.setHours(h, m, 0, 0);
      if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
      deadline = target.getTime();
      rest = rest.slice(until[0].length).trimStart();
      continue;
    }
    const hours = HOURS_RE.exec(rest);
    if (hours) {
      const n = Number(hours[1].replace(',', '.'));
      if (!Number.isFinite(n) || n < MIN_HOURS || n > MAX_HOURS) break;
      deadline = now.getTime() + Math.round(n * 3_600_000);
      rest = rest.slice(hours[0].length).trimStart();
      continue;
    }
    break;
  }
  return { text: rest.trim(), deadline };
}

const CONNECTION_RE = /ECONNREFUSED|ECONNRESET|fetch failed|non è raggiungibile|socket|\b5\d\d\b|sta ancora caricando/i;

/** Maps a failed turn to its recovery class: `kind` wins, otherwise the message decides (`json` is recovered like `other`). */
export function classifyTurnFailure(info: { kind?: TurnFailureKind; message: string }): GoalFailureClass {
  if (info.kind === 'connection') return 'connection';
  if (info.kind === 'loop') return 'loop';
  if (info.kind) return 'other';
  return CONNECTION_RE.test(info.message) ? 'connection' : 'other';
}

export interface GoalProgress {
  /** Edit activity: edited files + changed lines. */
  edited: number;
  /** Checklist items marked done. */
  done: number;
  /** Successful (non read-only) verifying/build commands. */
  verified: number;
}

export type ProgressVerdict = 'ok' | 'stalled' | 'dead';

/** Tracks one progress signature per working cycle: 4 cycles without change = stalled (re-armed every 2), 8 = dead. */
export class GoalProgressWatch {
  static readonly STALLED_AFTER = 4;
  static readonly DEAD_AFTER = 8;
  private last: string | null = null;
  private unchanged = 0;

  observe(p: GoalProgress): ProgressVerdict {
    const sig = `${p.edited}|${p.done}|${p.verified}`;
    if (this.last === null || sig !== this.last) {
      this.last = sig;
      this.unchanged = 0;
      return 'ok';
    }
    this.unchanged++;
    if (this.unchanged >= GoalProgressWatch.DEAD_AFTER) return 'dead';
    if (this.unchanged >= GoalProgressWatch.STALLED_AFTER && (this.unchanged - GoalProgressWatch.STALLED_AFTER) % 2 === 0) return 'stalled';
    return 'ok';
  }

  /** Cycles in a row with an unchanged signature (0 right after progress). */
  get cyclesWithoutChange(): number {
    return this.unchanged;
  }
}

export interface RecoveryLimits {
  maxConsecutiveNoProgress: number;
  maxTotal: number;
  /** Waits between server probes during one outage (default ≈ 17 minutes in total). */
  connectionBackoffMs: readonly number[];
}

export const DEFAULT_RECOVERY_LIMITS: RecoveryLimits = {
  maxConsecutiveNoProgress: 3,
  maxTotal: 12,
  connectionBackoffMs: [30_000, 60_000, 120_000, 240_000, 300_000, 300_000],
};

/** Bounds the automatic recoveries of one goal: never an endless retry loop, never "stopped at 2am for one error". */
export class RecoveryBudget {
  readonly limits: RecoveryLimits;
  private total = 0;
  private consecutive = 0;

  constructor(limits: Partial<RecoveryLimits> = {}) {
    this.limits = { ...DEFAULT_RECOVERY_LIMITS, ...limits };
  }

  get connectionBackoffMs(): readonly number[] {
    return this.limits.connectionBackoffMs;
  }

  get recoveries(): number {
    return this.total;
  }

  canRecover(_kind: GoalFailureClass): boolean {
    return this.total < this.limits.maxTotal && this.consecutive < this.limits.maxConsecutiveNoProgress;
  }

  recordRecovery(_kind: GoalFailureClass): void {
    this.total++;
    this.consecutive++;
  }

  /** Real progress (an edit, a done item, a verified command) resets the consecutive counter. */
  recordProgress(): void {
    this.consecutive = 0;
  }
}

function ms(t: Date | number): number {
  return typeof t === 'number' ? t : t.getTime();
}

/** True from `wrapUpMinutes` before the deadline on. */
export function wrapUpDue(now: Date | number, deadline: number | null | undefined, wrapUpMinutes: number): boolean {
  return deadline != null && ms(now) >= deadline - wrapUpMinutes * 60_000;
}

/** True once the deadline plus the grace period has passed: the goal is cut. */
export function hardStopDue(now: Date | number, deadline: number | null | undefined): boolean {
  return deadline != null && ms(now) >= deadline + HARD_STOP_GRACE_MS;
}
