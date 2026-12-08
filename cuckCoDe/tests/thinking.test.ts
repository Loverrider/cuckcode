import { describe, expect, it } from 'vitest';
import type { Mode } from '../src/shared/types';
import { StreamSplitter, decideThinking, splitThink } from '../src/main/agent/thinking';

const short = 'sistema il bug nel file';

describe('decideThinking', () => {
  it("'on' / 'off' always win", () => {
    for (const mode of ['code', 'goal', 'plan', 'ask', 'review', 'debug', 'grill', 'boost'] as Mode[]) {
      expect(decideThinking({ think: 'on', mode, message: short })).toBe(true);
      expect(decideThinking({ think: 'off', mode, message: 'refactor dell’architettura '.repeat(50) })).toBe(false);
    }
  });

  it("'auto' is true for boost, debug and plan", () => {
    for (const mode of ['boost', 'debug', 'plan'] as Mode[]) {
      expect(decideThinking({ think: 'auto', mode, message: short })).toBe(true);
    }
  });

  it("'auto' in goal: only on cycle 1 and on the audit turn", () => {
    const g = (goalCycle: number, isAudit = false) => decideThinking({ think: 'auto', mode: 'goal', message: short, goalCycle, isAudit });
    expect(g(1)).toBe(true);
    expect(g(2)).toBe(false);
    expect(g(7)).toBe(false);
    expect(g(5, true)).toBe(true);
  });

  it("'auto' in code/ask/review/grill: long message or complexity keywords only", () => {
    for (const mode of ['code', 'ask', 'review', 'grill'] as Mode[]) {
      const d = (message: string) => decideThinking({ think: 'auto', mode, message });
      expect(d(short)).toBe(false);
      expect(d('x'.repeat(600))).toBe(false);
      expect(d('x'.repeat(601))).toBe(true);
      for (const kw of ['architettura', 'refactor', 'progettare', 'perché', 'race condition', 'deadlock', 'ottimizzare', 'algoritmo', 'sicurezza', 'migrazione']) {
        expect(d(`valuta ${kw} del modulo`)).toBe(true);
      }
      expect(d('ARCHITETTURA del backend')).toBe(true);
    }
  });

  it('does not treat words merely containing "race" as a keyword', () => {
    expect(decideThinking({ think: 'auto', mode: 'code', message: 'controlla la traccia trace.log' })).toBe(false);
  });
});

describe('StreamSplitter / splitThink', () => {
  const run = (chunks: string[], hide: boolean) => {
    const s = new StreamSplitter(hide);
    let text = '';
    let reasoning = '';
    for (const c of chunks) {
      const r = s.push(c);
      text += r.text;
      reasoning += r.reasoning;
    }
    const f = s.flush();
    return { text: text + f.text, reasoning: reasoning + f.reasoning };
  };

  it('moves inline <think> blocks to reasoning', () => {
    expect(splitThink('<think>ragiono</think>risposta')).toEqual({ text: 'risposta', reasoning: 'ragiono' });
    expect(splitThink('prima <think>a</think> poi <think>b</think> fine')).toEqual({ text: 'prima  poi  fine', reasoning: 'ab' });
    expect(splitThink('nessun tag')).toEqual({ text: 'nessun tag', reasoning: '' });
  });

  it('handles tags split across arbitrary chunk boundaries', () => {
    const full = 'A<think>pensiero lungo</think>B';
    for (let size = 1; size <= 6; size++) {
      const chunks = full.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? [];
      expect(run(chunks, false)).toEqual({ text: 'AB', reasoning: 'pensiero lungo' });
    }
  });

  it('does not swallow lookalike text', () => {
    expect(run(['a < b e <thin', 'g> ok'], false).text).toBe('a < b e <thing> ok');
  });

  it('hides <tool_call> blocks from the visible text when requested', () => {
    const full = 'Creo il file.\n<tool_call>{"name":"x","arguments":{}}</tool_call>\nFatto.';
    for (const size of [1, 3, 7, 50]) {
      const chunks = full.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? [];
      const r = run(chunks, true);
      expect(r.text).toBe('Creo il file.\n\nFatto.');
      expect(r.text).not.toContain('tool_call');
    }
    expect(run([full], false).text).toContain('<tool_call>');
  });

  it('an unterminated <think> keeps everything as reasoning; unterminated tool_call is hidden', () => {
    expect(splitThink('ciao <think>mai chiuso')).toEqual({ text: 'ciao', reasoning: 'mai chiuso' });
    expect(run(['testo <tool_call>{"name"'], true).text).toBe('testo ');
  });
});
