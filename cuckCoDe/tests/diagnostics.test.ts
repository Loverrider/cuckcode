import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkBatchScript,
  checkJsonText,
  diagnosticsLanguage,
  formatDiagnostics,
  resetDiagnosticsCacheForTests,
  runSyntaxDiagnostics,
} from '../src/main/agent/diagnostics';
import { executeTool, type ToolContext } from '../src/main/agent/tools';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { makeTempDir, removeDir } from './helpers/harness';

const dirs: string[] = [];
function tmp(): string {
  const d = makeTempDir('diag');
  dirs.push(d);
  return d;
}
afterAll(() => dirs.forEach((d) => removeDir(d)));
beforeEach(() => resetDiagnosticsCacheForTests());

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
const errLines = (src: string) => checkBatchScript(crlf(src)).filter((i) => i.severity === 'error').map((i) => i.line);

describe('diagnosticsLanguage', () => {
  it('maps extensions', () => {
    expect(diagnosticsLanguage('a/B.PS1')).toBe('powershell');
    expect(diagnosticsLanguage('x.cmd')).toBe('batch');
    expect(diagnosticsLanguage('.babelrc')).toBe('json');
    expect(diagnosticsLanguage('x.mjs')).toBe('javascript');
    expect(diagnosticsLanguage('x.tsx')).toBe('typescript');
    expect(diagnosticsLanguage('x.txt')).toBeNull();
  });
});

describe('checkBatchScript', () => {
  it('accepts a realistic script with every tricky-but-valid pattern', () => {
    const src = [
      '@echo off',
      'setlocal enabledelayedexpansion',
      'rem comment with ( paren',
      ':: another ( comment',
      'if exist a.txt (echo yes) else (echo no)',
      'if exist "%ProgramFiles(x86)%\\x" (',
      '  echo Fatto ^(ok^)',
      '  echo "Fatto (ok)"',
      ') else (',
      '  echo nope',
      ')',
      'for %%i in (a b c) do (',
      '  echo %%i',
      ')',
      'echo text > file.txt',
      'echo text >> log.txt',
      'echo. 2>nul',
      'echo y| del x',
      'echo done & exit /b 0',
      'dir >nul 2>&1',
      'echo Uso: run ^<file^>',
      'echo a ^-^> b',
      'echo(',
      'call :helper arg',
      'goto :Helper2',
      ':helper',
      'echo in helper',
      'goto :eof',
      ':helper2',
      'call :eof',
      'goto %target%',
      'exit /b 0',
      '',
    ].join('\n');
    const issues = checkBatchScript(crlf(src));
    expect(issues).toEqual([]);
  });

  it('flags a missing label at the referencing line', () => {
    const issues = checkBatchScript(crlf('@echo off\ngoto :nowhere\necho x\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ line: 2, severity: 'error' });
    expect(issues[0].message).toContain('nowhere');
  });

  it('flags an unclosed block where it opened', () => {
    expect(errLines('@echo off\nif 1==1 (\n  echo a\n')).toEqual([2]);
  });

  it('flags a stray )', () => {
    expect(errLines('@echo off\necho a\n)\n')).toEqual([3]);
  });

  it('flags echo with a literal paren pair inside a block', () => {
    const lines = errLines('@echo off\nif 1==1 (\n  echo Fatto (ok)\n)\n');
    expect(lines).toEqual([3]);
  });

  it('flags unescaped < and arrows in echo text', () => {
    expect(errLines('@echo off\necho Uso: run <file>\n')).toEqual([2]);
    expect(errLines('@echo off\necho a -> b\n')).toEqual([2]);
    expect(errLines('@echo off\necho a => b\n')).toEqual([2]);
  });

  it('flags BOM and LF-only line endings', () => {
    const bom = checkBatchScript('﻿@echo off\r\necho a\r\n');
    expect(bom[0]).toMatchObject({ line: 1, severity: 'error' });
    const lf = checkBatchScript('@echo off\necho a\n');
    expect(lf.some((i) => i.severity === 'error')).toBe(true);
  });

  it('only warns for echo Tom & Jerry', () => {
    const issues = checkBatchScript(crlf('@echo off\necho Tom & Jerry\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ line: 2, severity: 'warning' });
  });
});

describe('checkJsonText', () => {
  it('accepts valid json and BOM', () => {
    expect(checkJsonText('﻿{"a":[1,2]}')).toEqual([]);
  });
  it('reports line/column', () => {
    const [i] = checkJsonText('{\n  "a": 1,\n  "b": ,\n}');
    expect(i.severity).toBe('error');
    expect(i.line).toBe(3);
    expect(i.column).toBeGreaterThan(0);
  });
  it('rejects empty', () => {
    expect(checkJsonText('  \n')[0]).toMatchObject({ line: 1, severity: 'error' });
  });
  it('jsonc accepts comments and trailing commas', () => {
    const src = '{\n  // c\n  "a": "x // not comment", /* b */\n  "b": [1, 2,],\n}\n';
    expect(checkJsonText(src, { jsonc: true })).toEqual([]);
    expect(checkJsonText(src).length).toBe(1);
  });
});

describe('runSyntaxDiagnostics', () => {
  it('json / tsconfig with comments', async () => {
    const d = tmp();
    const p = path.join(d, 'tsconfig.json');
    const content = '{\n  // c\n  "a": 1,\n}\n';
    fs.writeFileSync(p, content);
    expect((await runSyntaxDiagnostics(p, content)).status).toBe('ok');
    const q = path.join(d, 'data.json');
    const bad = '{\n  "a": 1,\n}\n';
    const r = await runSyntaxDiagnostics(q, bad);
    expect(r.status).toBe('errors');
    expect(r.issues[0].line).toBe(3);
  });

  it('javascript valid / invalid / JSX', async () => {
    const d = tmp();
    const ok = path.join(d, 'ok.js');
    fs.writeFileSync(ok, 'const a = 1;\nconsole.log(a);\n');
    const r1 = await runSyntaxDiagnostics(ok, '', { timeoutMs: 10000 });
    expect(r1.status).toBe('ok');

    const badContent = 'const a = 1;\nconst = 5;\nlet b = 2;\n';
    const bad = path.join(d, 'bad.js');
    fs.writeFileSync(bad, badContent);
    const r2 = await runSyntaxDiagnostics(bad, badContent, { timeoutMs: 10000 });
    expect(r2.status).toBe('errors');
    expect(r2.issues[0].line).toBe(2);
    expect(r2.issues[0].message.length).toBeGreaterThan(3);

    const jsxContent = 'export const A = () => (\n  <div className="x">hi</div>\n);\n';
    const jsx = path.join(d, 'a.js');
    fs.writeFileSync(jsx, jsxContent);
    const r3 = await runSyntaxDiagnostics(jsx, jsxContent, { timeoutMs: 10000 });
    expect(r3.status).toBe('skipped');
    expect(r3.note).toContain('JSX');

    // JSX is skipped before node runs: node's verdict on JSX depends on its version (Node 22 exits 0).
    const r4 = await runSyntaxDiagnostics(jsx, jsxContent, { timeoutMs: 10000, nodePath: path.join(d, 'no-such-node.exe') });
    expect(r4.status).toBe('skipped');
    expect(r4.note).toContain('JSX');
  });

  it('typescript and unsupported are skipped', async () => {
    const d = tmp();
    const ts = await runSyntaxDiagnostics(path.join(d, 'a.ts'), 'const a: number = 1;');
    expect(ts.status).toBe('skipped');
    expect(formatDiagnostics('a.ts', ts)).toContain('typecheck');
    const txt = await runSyntaxDiagnostics(path.join(d, 'a.txt'), 'x');
    expect(txt).toMatchObject({ status: 'skipped', checker: 'none' });
    expect(formatDiagnostics('a.txt', txt)).toBe('');
  });

  it('powershell valid / invalid', async () => {
    const d = tmp();
    const ok = path.join(d, 'ok.ps1');
    fs.writeFileSync(ok, 'function A {\n  Write-Output "x — y"\n}\n');
    const r1 = await runSyntaxDiagnostics(ok, '', { timeoutMs: 20000 });
    expect(r1.status).toBe('ok');
    const bad = path.join(d, 'bad.ps1');
    fs.writeFileSync(bad, 'Write-Output 1\nfunction A {\n  Write-Output 2\n');
    const r2 = await runSyntaxDiagnostics(bad, '', { timeoutMs: 20000 });
    expect(r2.status).toBe('errors');
    expect(r2.issues.some((i) => i.line !== null && i.line >= 2)).toBe(true);
    expect(formatDiagnostics('bad.ps1', r2)).toContain('[DIAGNOSTICA AUTOMATICA');
  });

  const py = ['python', 'py'].find((c) => {
    const args = c === 'py' ? ['-3', '-c', 'print(1)'] : ['-c', 'print(1)'];
    const r = spawnSync(c, args, { encoding: 'utf8' });
    return r.status === 0 && r.stdout.trim() === '1';
  });
  it.skipIf(!py)('python valid / invalid', async () => {
    const d = tmp();
    const cands = py === 'py' ? [['py', '-3']] : [['python']];
    const ok = path.join(d, 'ok.py');
    fs.writeFileSync(ok, 'x = 1\nprint(x)\n');
    expect((await runSyntaxDiagnostics(ok, '', { pythonCandidates: cands, timeoutMs: 10000 })).status).toBe('ok');
    const bad = path.join(d, 'bad.py');
    fs.writeFileSync(bad, 'x = 1\ndef f(:\n  pass\n');
    const r = await runSyntaxDiagnostics(bad, '', { pythonCandidates: cands, timeoutMs: 10000 });
    expect(r.status).toBe('errors');
    expect(r.issues[0].line).toBe(2);
    expect(fs.existsSync(path.join(d, '__pycache__'))).toBe(false);
  });
  it('python disabled -> skipped', async () => {
    const d = tmp();
    const p = path.join(d, 'a.py');
    fs.writeFileSync(p, 'x = 1\n');
    const r = await runSyntaxDiagnostics(p, '', { pythonCandidates: [] });
    expect(r).toMatchObject({ status: 'skipped', note: 'python non disponibile' });
  });

  it('never executes the checked code', async () => {
    const d = tmp();
    const m1 = path.join(d, 'marker1.txt');
    const m2 = path.join(d, 'marker2.txt');
    const js = path.join(d, 'x.js');
    fs.writeFileSync(js, `require('fs').writeFileSync(${JSON.stringify(m1)}, 'x');\n`);
    await runSyntaxDiagnostics(js, '', { timeoutMs: 10000 });
    const ps = path.join(d, 'x.ps1');
    fs.writeFileSync(ps, `New-Item '${m2}'\n`);
    await runSyntaxDiagnostics(ps, '', { timeoutMs: 20000 });
    expect(fs.existsSync(m1)).toBe(false);
    expect(fs.existsSync(m2)).toBe(false);
  });

  it('timeout and pre-aborted signal return skipped without throwing', async () => {
    const d = tmp();
    const js = path.join(d, 'x.js');
    fs.writeFileSync(js, 'const a = 1;\n');
    const t = await runSyntaxDiagnostics(js, '', { timeoutMs: 1 });
    expect(t.status).toBe('skipped');
    expect(t.note).toBe('timeout');
    const ac = new AbortController();
    ac.abort();
    const a = await runSyntaxDiagnostics(js, '', { signal: ac.signal });
    expect(a).toMatchObject({ status: 'skipped', note: 'interrotto' });
  });
});

describe('write_file / edit_file integration', () => {
  it('reports errors, then OK after a fixing edit; ignores .txt', async () => {
    const root = tmp();
    const ctx = {
      root,
      mode: 'code' as const,
      settings: { ...DEFAULT_SETTINGS },
      signal: new AbortController().signal,
      git: {} as never,
      setTodos: () => undefined,
    } satisfies ToolContext;

    const w = await executeTool('write_file', { path: 'cfg.json', content: '{\n  "a": 1,\n}\n' }, ctx);
    expect(w.status).toBe('done');
    expect(w.output).toContain('[DIAGNOSTICA AUTOMATICA — ERRORI SINTATTICI RILEVATI]');
    expect(w.syntax).toEqual({ status: 'errors', errors: 1 });

    const e = await executeTool('edit_file', { path: 'cfg.json', old_string: '"a": 1,', new_string: '"a": 1' }, ctx);
    expect(e.status).toBe('done');
    expect(e.output).toContain('Sintassi OK');
    expect(e.syntax?.status).toBe('ok');

    const t = await executeTool('write_file', { path: 'n.txt', content: 'a (' }, ctx);
    expect(t.output).not.toMatch(/Sintassi|DIAGNOSTICA|saltata/);
    expect(t.syntax).toBeUndefined();

    const off = await executeTool('write_file', { path: 'off.json', content: '{' }, { ...ctx, diagnostics: false });
    expect(off.syntax).toBeUndefined();
  });
});
