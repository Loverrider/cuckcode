import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { executeTool, findPlaceholder, type ToolContext } from '../src/main/agent/tools';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { createHarness, makeTempDir, removeDir, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});
function setup() {
  const root = makeTempDir('cuck-edit');
  dirs.push(root);
  const ctx: ToolContext = { root, mode: 'code', settings: { ...DEFAULT_SETTINGS }, signal: new AbortController().signal, git: {} as never, setTodos: () => undefined };
  const p = (f: string) => path.join(root, f);
  const w = (f: string, c: string) => fs.writeFileSync(p(f), c);
  const r = (f: string) => fs.readFileSync(p(f), 'utf8');
  const edit = (f: string, o: string, n: string, all = false) =>
    executeTool('edit_file', { path: f, old_string: o, new_string: n, ...(all ? { replace_all: true } : {}) }, ctx);
  const write = (f: string, content: string) => executeTool('write_file', { path: f, content }, ctx);
  return { ctx, root, p, w, r, edit, write };
}
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

describe('edit_file post-edit snippet', () => {
  it('shows ±5 numbered lines (middle, start, end)', async () => {
    const t = setup();
    t.w('a.txt', numbered(30).join('\n') + '\n');
    const mid = await t.edit('a.txt', 'line 15', 'LINE 15');
    expect(mid.status).toBe('done');
    expect(mid.output).toContain('Righe 10–20 dopo la modifica:');
    expect(mid.output).toContain('15: LINE 15');
    expect(mid.output).toContain('10: line 10');
    expect(mid.output).toContain('20: line 20');
    expect(mid.output).not.toContain('21: line 21');
    const start = await t.edit('a.txt', 'line 1\n', 'first\n');
    expect(start.output).toContain('Righe 1–6 dopo la modifica:');
    expect(start.output).toContain('1: first');
    const end = await t.edit('a.txt', 'line 30', 'last');
    expect(end.output).toContain('Righe 25–31 dopo la modifica:');
    expect(end.output).toContain('30: last');
  });

  it('elides a big inserted block and notes replace_all', async () => {
    const t = setup();
    t.w('a.txt', 'head\nXX\ntail\n');
    const big = numbered(60).join('\n');
    const res = await t.edit('a.txt', 'XX', big);
    expect(res.output).toContain('Righe 1–');
    expect(res.output).toContain('\n…\n');
    expect(res.output).toContain('16: line 15');
    expect(res.output).not.toContain('30: line 29');
    expect(res.output).toContain('61: line 60');
    t.w('b.txt', 'x\nfoo\nx\nfoo\nfoo\n');
    const all = await t.edit('b.txt', 'foo', 'bar', true);
    expect(all.output).toContain('(3 sostituzioni)');
    expect(all.output).toContain('(+2 altre sostituzioni non mostrate)');
  });

  it('keeps CRLF consistent when new_string is LF', async () => {
    const t = setup();
    t.w('c.txt', 'a\r\nb\r\nc\r\n');
    await t.edit('c.txt', 'b', 'b1\nb2');
    expect(t.r('c.txt')).toBe('a\r\nb1\r\nb2\r\nc\r\n');
    t.w('d.txt', 'a\nb\nc\n');
    await t.edit('d.txt', 'b', 'b1\r\nb2');
    expect(t.r('d.txt')).toBe('a\nb1\nb2\nc\n');
  });
});

describe('edit_file tolerant fallback', () => {
  it('applies a unique normalized match, keeping CRLF', async () => {
    const t = setup();
    t.w('a.txt', 'one\r\nfoo(1);   \r\nbar(2);\t\r\nend\r\n');
    const res = await t.edit('a.txt', 'foo(1);\nbar(2);\n', 'foo(9);\nbar(8);\n');
    expect(res.status).toBe('done');
    expect(res.output).toContain('(match tollerante: fine-riga e spazi finali normalizzati)');
    expect(t.r('a.txt')).toBe('one\r\nfoo(9);\r\nbar(8);\r\nend\r\n');
  });

  it('an old_string starting with a line break does not leave a stray CR in a CRLF file', async () => {
    const t = setup();
    t.w('a.txt', 'one  \r\nfoo(1); \r\nend\r\n');
    const res = await t.edit('a.txt', '\nfoo(1);\nend', '\nfoo(9);\nend');
    expect(res.status).toBe('done');
    expect(res.output).toContain('match tollerante');
    expect(t.r('a.txt')).toBe('one  \r\nfoo(9);\r\nend\r\n');
  });

  it('never applies when the normalized match is ambiguous', async () => {
    const t = setup();
    const src = 'x\r\nfoo(1);  \r\ny\r\nfoo(1); \r\nz\r\n';
    t.w('a.txt', src);
    const res = await t.edit('a.txt', 'foo(1);\n', 'bar\n', true);
    expect(res.status).toBe('error');
    expect(t.r('a.txt')).toBe(src);
  });

  it('not found lists similar lines with numbers', async () => {
    const t = setup();
    t.w('a.txt', 'alpha\nconst totalPrice = computeTotal(items);\nomega\n');
    const res = await t.edit('a.txt', 'const totalPrise = computeTotal(items);', 'x');
    expect(res.status).toBe('error');
    expect(res.output).toContain('old_string non trovato');
    expect(res.output).toContain('Righe più simili nel file:');
    expect(res.output).toContain('  riga 2: const totalPrice = computeTotal(items);');
    const none = await t.edit('a.txt', 'zzzzzzzzzzzz qqqq', 'x');
    expect(none.output).not.toContain('Righe più simili');
  });

  it('ambiguous exact match keeps its message', async () => {
    const t = setup();
    t.w('a.txt', 'q\nq\n');
    const res = await t.edit('a.txt', 'q', 'r');
    expect(res.status).toBe('error');
    expect(res.output).toContain('compare 2 volte');
  });
});

describe('placeholder detector', () => {
  it.each(['// ...', '  // ... rest of code', '/* ... */', '# ... rest of', '<!-- ... -->', '-- ...', 'REM ...', '// ... resto del file invariato', '# … existing code'])(
    'flags %s',
    (l) => {
      expect(findPlaceholder(`a\n${l}\nb`)).toMatchObject({ line: 2 });
    },
  );
  it.each(['foo(...args)', "console.log('...')", 'def f():\n    ...', 'for i in 1...10', 'x = "// ... rest of"', 'const a = [...b];', '// normal comment'])(
    'ignores %s',
    (l) => {
      expect(findPlaceholder(l)).toBeNull();
    },
  );
  it('skips placeholders already present in the reference text', () => {
    expect(findPlaceholder('// ...', '// ...')).toBeNull();
  });
});

describe('write_file hardening', () => {
  it('warns on truncation but still writes and returns done', async () => {
    const t = setup();
    t.w('big.ts', numbered(120).join('\n') + '\n');
    const res = await t.write('big.ts', numbered(30).join('\n') + '\n');
    expect(res.status).toBe('done');
    expect(res.output).toContain('[ATTENZIONE — POSSIBILE TRONCAMENTO]');
    expect(res.output).toContain('il file aveva 121 righe, ora 31');
    expect(t.r('big.ts')).toBe(numbered(30).join('\n') + '\n');
  });
  it('warns on a placeholder line', async () => {
    const t = setup();
    const res = await t.write('p.ts', 'function a() {}\n// ... rest of code\n');
    expect(res.status).toBe('done');
    expect(res.output).toContain('segnaposto sospetto alla riga 2');
    const ed = await t.edit('p.ts', 'function a() {}', 'function a() {}\n// ... existing code ...');
    expect(ed.status).toBe('done');
    expect(ed.output).toContain('[ATTENZIONE — POSSIBILE TRONCAMENTO]');
  });
  it('no warning on normal rewrite or new file', async () => {
    const t = setup();
    t.w('big.ts', numbered(120).join('\n') + '\n');
    expect((await t.write('big.ts', numbered(100).join('\n') + '\n')).output).not.toContain('ATTENZIONE');
    expect((await t.write('new.ts', 'x\n')).output).not.toContain('ATTENZIONE');
    t.w('short.ts', numbered(20).join('\n'));
    expect((await t.write('short.ts', 'a')).output).not.toContain('ATTENZIONE');
  });
});

describe('BOM and EOL handling', () => {
  it('strips BOM on .bat/.json/.sh (write) and keeps it on .ps1', async () => {
    const t = setup();
    const j = await t.write('a.json', '﻿{"a":1}');
    expect(j.output).toContain('(BOM UTF-8 rimosso)');
    expect(t.r('a.json').charCodeAt(0)).not.toBe(0xfeff);
    await t.write('a.bat', '﻿@echo off\n');
    expect(t.r('a.bat')).toBe('@echo off\r\n');
    await t.write('a.sh', '﻿#!/bin/sh\r\necho 1\r\n');
    expect(t.r('a.sh')).toBe('#!/bin/sh\necho 1\n');
    await t.write('a.ps1', '﻿Write-Output "è"\n');
    expect(t.r('a.ps1').charCodeAt(0)).toBe(0xfeff);
  });
  it('strips BOM on edit for .bat/.json, keeps on .ps1', async () => {
    const t = setup();
    t.w('a.json', '﻿{"a":1}');
    const e = await t.edit('a.json', '"a":1', '"a":2');
    expect(e.output).toContain('(BOM UTF-8 rimosso)');
    expect(t.r('a.json')).toBe('{"a":2}');
    t.w('a.bat', '﻿@echo off\r\necho a\r\n');
    await t.edit('a.bat', 'echo a', 'echo b');
    expect(t.r('a.bat')).toBe('@echo off\r\necho b\r\n');
    t.w('a.ps1', '﻿a\nb\n');
    await t.edit('a.ps1', 'b', 'c');
    expect(t.r('a.ps1')).toBe('﻿a\nc\n');
  });
  it('preserves the dominant EOL of an overwritten file', async () => {
    const t = setup();
    t.w('crlf.txt', 'a\r\nb\r\n');
    await t.write('crlf.txt', 'x\ny\nz\n');
    expect(t.r('crlf.txt')).toBe('x\r\ny\r\nz\r\n');
    t.w('lf.txt', 'a\nb\n');
    await t.write('lf.txt', 'x\r\ny\r\n');
    expect(t.r('lf.txt')).toBe('x\ny\n');
    await t.write('fresh.txt', 'x\r\ny\n');
    expect(t.r('fresh.txt')).toBe('x\r\ny\n');
  });
});

describe('non-blocking at runner level', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
  const scripted: ScriptedMock[] = [];
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(async () => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    while (scripted.length) await scripted.pop()?.close();
  });

  const script = (finalText: string) =>
    startScriptedMock((_req, i) => {
      if (i === 0) return { toolCalls: [{ name: 'write_file', args: { path: 'big.ts', content: 'short\n' } }] };
      if (i === 1) return { toolCalls: [{ name: 'run_command', args: { command: 'Write-Output a && Write-Output b' } }] };
      return { text: finalText };
    });

  it('a turn with a truncating write and a failing command still reaches the final step', async () => {
    const m = await script('Fatto.');
    scripted.push(m);
    const h = createHarness(m);
    harnesses.push(h);
    fs.writeFileSync(path.join(h.root, 'big.ts'), numbered(120).join('\n') + '\n');
    await h.runner.submit('riscrivi big.ts');
    // 3 scripted steps + 1 existing verification-gate round (a write happened, no command passed afterwards).
    expect(m.requests.length).toBe(4);
    expect(JSON.stringify(m.requests[3].messages.at(-1))).toContain('VERIFICA OBBLIGATORIA');
    expect(h.tools().map((t) => [t.tool, t.status])).toEqual([
      ['write_file', 'done'],
      ['run_command', 'error'],
    ]);
    expect(h.read('big.ts')).toBe('short\n');
    expect(h.runner.getState()).toMatchObject({ running: false, phase: 'idle' });
    const toolMsgs = m.requests[2].messages.filter((x) => x.role === 'tool').map((x) => String(x.content));
    expect(toolMsgs[0]).toContain('POSSIBILE TRONCAMENTO');
    expect(toolMsgs[1]).toContain('[SUGGERIMENTO POWERSHELL 5.1]');
  });

  it('the same inside /goal ends with phase done', async () => {
    const m = await script('Obiettivo raggiunto. <!-- GOAL_COMPLETE -->');
    scripted.push(m);
    const h = createHarness(m, { goalAutoApprove: true });
    harnesses.push(h);
    fs.writeFileSync(path.join(h.root, 'big.ts'), numbered(120).join('\n') + '\n');
    await h.runner.submit('/goal riscrivi big.ts');
    expect(h.runner.getState().goal?.phase).toBe('done');
    expect(h.runner.getState()).toMatchObject({ running: false, phase: 'idle' });
  });
});
