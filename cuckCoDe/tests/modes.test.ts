import { describe, expect, it } from 'vitest';
import { MODES, RETIRED_COMMANDS, SLASH_COMMANDS, modeFromSlash, modeMeta, parseSlash } from '../src/shared/modes';

describe('parseSlash', () => {
  it('parses a bare command and a command with arguments', () => {
    expect(parseSlash('/compact')).toEqual({ cmd: '/compact', args: '' });
    expect(parseSlash('/goal fix tests')).toEqual({ cmd: '/goal', args: 'fix tests' });
    expect(parseSlash('/plan   riscrivi il modulo   ')).toEqual({ cmd: '/plan', args: 'riscrivi il modulo' });
  });
  it('lower-cases the command but not the arguments', () => {
    expect(parseSlash('/THINK On')).toEqual({ cmd: '/think', args: 'On' });
  });
  it('keeps multi-line arguments', () => {
    expect(parseSlash('/goal riga uno\nriga due')).toEqual({ cmd: '/goal', args: 'riga uno\nriga due' });
  });
  it('supports hyphenated commands', () => {
    expect(parseSlash('/grill-me app di todo')).toEqual({ cmd: '/grill-me', args: 'app di todo' });
    expect(parseSlash('/no-question costruisci una CLI di backup')).toEqual({ cmd: '/no-question', args: 'costruisci una CLI di backup' });
    expect(parseSlash('sistema il login /no-question')).toEqual({ cmd: '/no-question', args: 'sistema il login' });
    expect(parseSlash('crea /no-question una dashboard')).toEqual({ cmd: '/no-question', args: 'crea una dashboard' });
  });
  it('parses known slash commands anywhere in the message (mid-message and end-of-message)', () => {
    expect(parseSlash('fammi questa feature /plan')).toEqual({ cmd: '/plan', args: 'fammi questa feature' });
    expect(parseSlash('controlla src/app.ts /review')).toEqual({ cmd: '/review', args: 'controlla src/app.ts' });
    expect(parseSlash('analizza /review il modulo')).toEqual({ cmd: '/review', args: 'analizza il modulo' });
    expect(parseSlash('spiegami questo /ask')).toEqual({ cmd: '/ask', args: 'spiegami questo' });
    expect(parseSlash('leggi /goal')).toEqual({ cmd: '/goal', args: 'leggi' });
    expect(parseSlash('sistema il bug\n/debug')).toEqual({ cmd: '/debug', args: 'sistema il bug' });
    expect(parseSlash('intervista /GRILL-ME sui requisiti')).toEqual({ cmd: '/grill-me', args: 'intervista sui requisiti' });
  });
  it('returns null for normal text, paths, URLs, code blocks, unknown mid-message slashes, and empty input', () => {
    expect(parseSlash('ciao')).toBeNull();
    expect(parseSlash('')).toBeNull();
    expect(parseSlash('   ')).toBeNull();
    expect(parseSlash('/usr/bin/env')).toBeNull();
    expect(parseSlash('/')).toBeNull();
    expect(parseSlash('leggi https://site.com/plan e dimmi')).toBeNull();
    expect(parseSlash('apri src/plan/index.ts')).toBeNull();
    expect(parseSlash('vedi /plan/file.ts per i dettagli')).toBeNull();
    expect(parseSlash('usa il comando `/plan` per pianificare')).toBeNull();
    expect(parseSlash('esempio:\n```\n/goal test\n```')).toBeNull();
    expect(parseSlash('usa /frobnicate nel router')).toBeNull();
  });
});

describe('modeFromSlash / catalogue', () => {
  it('maps every mode slash to its mode', () => {
    for (const m of MODES) expect(modeFromSlash(m.slash)).toBe(m.id);
    expect(modeFromSlash('/grill')).toBe('grill');
  });
  it('returns null for non-mode commands', () => {
    for (const c of ['/approve', '/compact', '/think', '/auto', '/save', '/resume', '/clear', '/stop', '/unknown']) {
      expect(modeFromSlash(c)).toBeNull();
    }
  });
  it('marks plan/ask/review/grill as read-only', () => {
    expect(MODES.filter((m) => m.readOnly).map((m) => m.id).sort()).toEqual(['ask', 'grill', 'plan', 'review']);
    expect(modeMeta('plan').readOnly).toBe(true);
    expect(modeMeta('code').readOnly).toBe(false);
  });
  it('v3 SLASH_COMMANDS exposes one-shot modes and controls, excluding default/retired commands', () => {
    const cmds = SLASH_COMMANDS.map((c) => c.cmd);
    for (const c of ['/goal', '/no-question', '/plan', '/approve', '/ask', '/review', '/debug', '/grill-me', '/compact', '/clear', '/stop']) {
      expect(cmds).toContain(c);
    }
    for (const omitted of ['/code', '/boost', '/think', '/auto', '/save', '/resume']) {
      expect(cmds).not.toContain(omitted);
    }
    for (const added of ['/init', '/status', '/report']) {
      const c = SLASH_COMMANDS.find((x) => x.cmd === added);
      expect(c?.description.length).toBeGreaterThan(10);
      expect(c?.args).toBe('');
    }
    expect(SLASH_COMMANDS.find((c) => c.cmd === '/review')?.args).toBe('[cosa — default: modifiche non committate]');
    expect(SLASH_COMMANDS.find((c) => c.cmd === '/compact')?.args).toBe('[tema]');
    for (const retired of ['/think', '/auto', '/save', '/resume']) {
      expect(RETIRED_COMMANDS[retired]).toBeTruthy();
    }
    expect(Object.keys(RETIRED_COMMANDS).sort()).toEqual(['/auto', '/resume', '/save', '/think']);
  });
  it('parses /init, /status, /report and /compact [tema], also mid-message', () => {
    expect(parseSlash('/init')).toEqual({ cmd: '/init', args: '' });
    expect(parseSlash('/status')).toEqual({ cmd: '/status', args: '' });
    expect(parseSlash('/report')).toEqual({ cmd: '/report', args: '' });
    expect(parseSlash('/compact sicurezza del login')).toEqual({ cmd: '/compact', args: 'sicurezza del login' });
    expect(parseSlash('mostrami /status')).toEqual({ cmd: '/status', args: 'mostrami' });
    expect(parseSlash('vedi src/status/report.ts e https://x.it/init')).toBeNull();
    expect(modeFromSlash('/init')).toBeNull();
    expect(modeFromSlash('/status')).toBeNull();
    expect(modeFromSlash('/report')).toBeNull();
  });
});
