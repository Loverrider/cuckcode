// Night shift: pure helpers (deadline parsing, failure classification, progress watch, recovery budget, deadline checks).
import { describe, expect, it } from 'vitest';
import {
  classifyTurnFailure,
  GoalProgressWatch,
  HARD_STOP_GRACE_MS,
  hardStopDue,
  parseGoalArgs,
  RecoveryBudget,
  wrapUpDue,
} from '../src/main/agent/goal-guard';

describe('parseGoalArgs', () => {
  const now = new Date(2026, 5, 10, 22, 30, 0, 0); // 10 Jun 2026, 22:30 local

  it('keeps a plain objective untouched, without deadline', () => {
    expect(parseGoalArgs('  crea goal.txt  ', now)).toEqual({ text: 'crea goal.txt', deadline: null });
    expect(parseGoalArgs('[[goal]] crea goal.txt', now)).toEqual({ text: '[[goal]] crea goal.txt', deadline: null });
  });

  it('--entro / --until HH:MM: the next occurrence of that local time', () => {
    const later = parseGoalArgs('--entro 23:15 fai il refactor', now);
    expect(later.text).toBe('fai il refactor');
    expect(new Date(later.deadline as number)).toEqual(new Date(2026, 5, 10, 23, 15, 0, 0));
    const en = parseGoalArgs('--until 7:05 fix', now);
    expect(en.text).toBe('fix');
    expect(new Date(en.deadline as number)).toEqual(new Date(2026, 5, 11, 7, 5, 0, 0)); // already past today -> tomorrow
  });

  it('a time equal to "now" counts as already past: tomorrow', () => {
    const r = parseGoalArgs('--entro 22:30 x', now);
    expect(new Date(r.deadline as number)).toEqual(new Date(2026, 5, 11, 22, 30, 0, 0));
  });

  it('--ore / --hours N accepts decimals (comma too) within 0.25–24', () => {
    expect(parseGoalArgs('--ore 2 obiettivo', now)).toEqual({ text: 'obiettivo', deadline: now.getTime() + 2 * 3_600_000 });
    expect(parseGoalArgs('--hours 1.5 goal', now).deadline).toBe(now.getTime() + 5_400_000);
    expect(parseGoalArgs('--ore 0,25 goal', now).deadline).toBe(now.getTime() + 900_000);
    expect(parseGoalArgs('--ore 24 goal', now).deadline).toBe(now.getTime() + 24 * 3_600_000);
  });

  it('accepts several leading options (the last deadline wins)', () => {
    const r = parseGoalArgs('--ore 1 --entro 23:00 lavora', now);
    expect(r.text).toBe('lavora');
    expect(new Date(r.deadline as number)).toEqual(new Date(2026, 5, 10, 23, 0, 0, 0));
  });

  it.each(['--ore 0.1 x', '--ore 25 x', '--ore abc x', '--entro 25:00 x', '--entro 12:60 x', '--entro mezzanotte x', '--foo 3 x', '--ore'])(
    'invalid or unknown option %j is plain text, no deadline',
    (args) => {
      expect(parseGoalArgs(args, now)).toEqual({ text: args.trim(), deadline: null });
    },
  );

  it('options after the objective start are part of the text', () => {
    expect(parseGoalArgs('crea qualcosa --ore 2', now)).toEqual({ text: 'crea qualcosa --ore 2', deadline: null });
  });

  it('options only: empty text (the caller prints the usage)', () => {
    expect(parseGoalArgs('--ore 2', now)).toEqual({ text: '', deadline: now.getTime() + 7_200_000 });
  });
});

describe('classifyTurnFailure', () => {
  it('kind wins over the message', () => {
    expect(classifyTurnFailure({ kind: 'connection', message: 'boh' })).toBe('connection');
    expect(classifyTurnFailure({ kind: 'loop', message: 'ECONNREFUSED' })).toBe('loop');
    expect(classifyTurnFailure({ kind: 'json', message: 'fetch failed' })).toBe('other');
    expect(classifyTurnFailure({ kind: 'other', message: 'HTTP 503' })).toBe('other');
  });

  it.each([
    'connect ECONNREFUSED 127.0.0.1:8080',
    'TypeError: fetch failed',
    'Qwen4 non è raggiungibile su http://127.0.0.1:8080. Avvialo dalla barra in alto.',
    'read ECONNRESET socket hang up',
    'Errore HTTP 500 dal server Qwen4: boom',
    'Qwen4 sta ancora caricando il modello (HTTP 503). Riprova tra poco.',
  ])('without kind: %j is a connection problem', (message) => {
    expect(classifyTurnFailure({ message })).toBe('connection');
  });

  it('without kind: anything else is other', () => {
    expect(classifyTurnFailure({ message: 'Il modello ha prodotto JSON non valido' })).toBe('other');
    expect(classifyTurnFailure({ message: 'porta 8080 occupata' })).toBe('other');
  });
});

describe('GoalProgressWatch', () => {
  const p = { edited: 1, done: 0, verified: 0 };

  it('stays ok while the signature changes', () => {
    const w = new GoalProgressWatch();
    expect(w.observe(p)).toBe('ok');
    expect(w.observe({ ...p, edited: 5 })).toBe('ok');
    expect(w.observe({ ...p, edited: 5, done: 1 })).toBe('ok');
    expect(w.observe({ ...p, edited: 5, done: 1, verified: 1 })).toBe('ok');
    expect(w.cyclesWithoutChange).toBe(0);
  });

  it('stalled after 4 cycles without change (re-armed every 2), dead after 8', () => {
    const w = new GoalProgressWatch();
    const seq: string[] = [w.observe(p)];
    for (let i = 0; i < 8; i++) seq.push(w.observe(p));
    expect(seq).toEqual(['ok', 'ok', 'ok', 'ok', 'stalled', 'ok', 'stalled', 'ok', 'dead']);
    expect(w.cyclesWithoutChange).toBe(8);
  });

  it('any change resets the counters', () => {
    const w = new GoalProgressWatch();
    w.observe(p);
    for (let i = 0; i < 4; i++) w.observe(p);
    expect(w.observe({ ...p, verified: 1 })).toBe('ok');
    expect(w.cyclesWithoutChange).toBe(0);
    for (let i = 0; i < 3; i++) expect(w.observe({ ...p, verified: 1 })).toBe('ok');
    expect(w.observe({ ...p, verified: 1 })).toBe('stalled');
  });
});

describe('RecoveryBudget', () => {
  it('defaults: 3 consecutive recoveries without progress, 12 in total, ≈17 min of backoff', () => {
    const b = new RecoveryBudget();
    expect(b.limits.maxConsecutiveNoProgress).toBe(3);
    expect(b.limits.maxTotal).toBe(12);
    expect(b.connectionBackoffMs).toEqual([30000, 60000, 120000, 240000, 300000, 300000]);
    expect(b.connectionBackoffMs.reduce((a, c) => a + c, 0)).toBe(1_050_000);
  });

  it('stops after 3 consecutive recoveries; progress resets the streak', () => {
    const b = new RecoveryBudget();
    for (let i = 0; i < 3; i++) {
      expect(b.canRecover('loop')).toBe(true);
      b.recordRecovery('loop');
    }
    expect(b.canRecover('loop')).toBe(false);
    expect(b.canRecover('connection')).toBe(false);
    b.recordProgress();
    expect(b.canRecover('other')).toBe(true);
  });

  it('never exceeds 12 recoveries in total, even with progress in between', () => {
    const b = new RecoveryBudget();
    for (let i = 0; i < 12; i++) {
      expect(b.canRecover('connection')).toBe(true);
      b.recordRecovery('connection');
      b.recordProgress();
    }
    expect(b.recoveries).toBe(12);
    expect(b.canRecover('connection')).toBe(false);
  });

  it('limits can be overridden (deterministic tests)', () => {
    const b = new RecoveryBudget({ connectionBackoffMs: [1, 2], maxTotal: 1 });
    expect(b.connectionBackoffMs).toEqual([1, 2]);
    b.recordRecovery('loop');
    expect(b.canRecover('loop')).toBe(false);
  });
});

describe('wrapUpDue / hardStopDue', () => {
  const deadline = new Date(2026, 5, 11, 6, 0, 0).getTime();
  const min = (n: number) => n * 60_000;

  it('wrap-up starts wrapUpMinutes before the deadline', () => {
    expect(wrapUpDue(deadline - min(31), deadline, 30)).toBe(false);
    expect(wrapUpDue(deadline - min(30), deadline, 30)).toBe(true);
    expect(wrapUpDue(new Date(deadline + min(5)), deadline, 30)).toBe(true);
  });

  it('no deadline: never due', () => {
    expect(wrapUpDue(Date.now(), null, 30)).toBe(false);
    expect(wrapUpDue(Date.now(), undefined, 30)).toBe(false);
    expect(hardStopDue(Date.now() + 10 * 3_600_000, null)).toBe(false);
  });

  it('hard stop = deadline + 20 minutes of grace', () => {
    expect(HARD_STOP_GRACE_MS).toBe(min(20));
    expect(hardStopDue(deadline + min(19), deadline)).toBe(false);
    expect(hardStopDue(deadline + min(20), deadline)).toBe(true);
  });
});
