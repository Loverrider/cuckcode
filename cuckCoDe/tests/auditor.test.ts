// Pillar 3: deterministic anti-stub scanner + isolated read-only Fresh-Eyes Auditor wired into /goal.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AUDIT_FIX_MARKER,
  AUDITOR_MARKER,
  AUDITOR_MAX_ROUNDS,
  AUDITOR_TOOLS,
  buildAuditFixPrompt,
  buildAuditorUserMessage,
  buildStubGatePrompt,
  isStubScannableFile,
  parseAuditReport,
  runFreshEyesAudit,
  scanForStubs,
  scanTextForStubs,
  STUB_GATE_MARKER,
} from '../src/main/agent/auditor';
import { GOAL_COMPLETE } from '../src/main/agent/prompts';
import { GitService } from '../src/main/services/git-service';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { createHarness, makeTempDir, removeDir, startMockLlama, type Harness, type MockLlama } from './helpers/harness';

const lines = (hits: Array<{ line: number }>) => hits.map((h) => h.line);

describe('anti-stub scanner (deterministic, 0 GPU)', () => {
  it('flags TODO/FIXME/XXX, elided code, stub comments and not-implemented throws in C-family code with exact lines', () => {
    const src = [
      'export function a(): number {', // 1
      '  // TODO: implement the real parser', // 2
      '  return 0;', // 3
      '}', // 4
      '/* FIXME later */', // 5
      'function b() {', // 6
      '  // ... existing code ...', // 7
      '  throw new Error("not implemented");', // 8
      '}', // 9
      '/*', // 10
      ' * XXX: multi-line block', // 11
      ' */', // 12
      'function c() { /* rest of implementation */ }', // 13
      '// stub', // 14
      'const x = 1; // ...', // 15
    ].join('\n');
    const hits = scanTextForStubs('src/a.ts', src);
    expect(lines(hits)).toEqual([2, 5, 7, 8, 11, 13, 14, 15]);
    expect(hits[0]).toMatchObject({ file: 'src/a.ts', line: 2, kind: 'marker', text: '// TODO: implement the real parser' });
    expect(hits.find((h) => h.line === 8)?.kind).toBe('not-implemented');
    expect(hits.find((h) => h.line === 7)?.kind).toBe('elided-code');
  });

  it('has no false positives on identifiers, strings, URLs, preprocessor lines or real status codes', () => {
    const src = [
      '#include <ntddk.h>',
      '#define TODO_LIST_MAX 4',
      'const todoList = [];',
      'update_todo(items);',
      'const url = "http://example.com/a//b"; const glob = "src/*";',
      'const stubbed = makeStub(); // returns the configured value',
      'return STATUS_NOT_IMPLEMENTED;',
      'const s = "// TODO inside a string";',
      'int implementsHere = 0;',
    ].join('\n');
    expect(scanTextForStubs('drv/main.c', src)).toEqual([]);
    expect(scanTextForStubs('src/app.ts', src.replace('#include <ntddk.h>', '').replace('#define TODO_LIST_MAX 4', ''))).toEqual([]);
  });

  it('handles hash, batch, PowerShell and Python rules (abstract methods are legitimate)', () => {
    const py = ['def f():', '    pass  # TODO: real logic', 'color = "#fff"', 'class A(ABC):', '    @abstractmethod', '    def g(self):', '        raise NotImplementedError', 'def h():', '    raise NotImplementedError'].join('\n');
    expect(lines(scanTextForStubs('tool.py', py))).toEqual([2, 9]);
    expect(lines(scanTextForStubs('build.bat', '@echo off\nREM TODO: sign the binary\n:: FIXME\necho ok'))).toEqual([2, 3]);
    expect(lines(scanTextForStubs('run.ps1', '<# PLACEHOLDER\nmulti #>\nWrite-Host "#TODO not a comment"\n# implement here'))).toEqual([1, 4]);
  });

  it('ignores markers that already existed before the agent edited the file (baseline), reports only new ones', () => {
    const before = 'int f(void) {\n  // TODO: legacy note from the user\n  return 1;\n}\n';
    const after = 'int f(void) {\n  // TODO: legacy note from the user\n  return 1;\n}\nint g(void) {\n  // TODO: implement\n  return 0;\n}\n';
    expect(lines(scanTextForStubs('src/f.c', after, before))).toEqual([6]);
    expect(scanTextForStubs('src/f.c', after, after)).toEqual([]);
  });

  it('only scans production source files (no tests, docs, data or vendored code)', () => {
    for (const f of ['src/a.c', 'drv/ndis.h', 'app/main.ts', 'tool.py', 'run.ps1', 'b.bat', 'q.sql', 'ui/App.vue']) expect(isStubScannableFile(f)).toBe(true);
    for (const f of ['tests/a.ts', 'src/a.test.ts', 'pkg/x_test.go', 'test_tool.py', 'README.md', 'notes.txt', 'data.json', 'node_modules/x/index.js', 'dist/main.cjs', '__tests__/b.tsx']) {
      expect(isStubScannableFile(f)).toBe(false);
    }
  });

  it('scanForStubs reads touched files from disk relative to the root, skipping missing and non-code files', () => {
    const root = makeTempDir('stubscan');
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'a.c'), 'int a(void) {\n  /* TODO */\n  return 0;\n}\n');
      fs.writeFileSync(path.join(root, 'notes.md'), 'TODO: write docs');
      const hits = scanForStubs(root, ['src/a.c', 'notes.md', 'missing.c']);
      expect(hits).toEqual([{ file: 'src/a.c', line: 2, text: '/* TODO */', kind: 'marker' }]);
      expect(buildStubGatePrompt(hits)).toContain(STUB_GATE_MARKER);
      expect(buildStubGatePrompt(hits)).toContain('src/a.c:2');
    } finally {
      removeDir(root);
    }
  });
});

describe('parseAuditReport', () => {
  it('PASS without issues is not blocking', () => {
    expect(parseAuditReport('## Verdetto: PASS\nNessun problema concreto.')).toEqual({ verdict: 'PASS', issues: [], blocking: false });
  });
  it('CRITICO/ALTO lines are blocking; locations are extracted; MEDIO alone is not blocking', () => {
    const r = parseAuditReport(
      '## Verdetto: ISSUES\n- CRITICO · src/net.c:42 · buffer overflow su memcpy · fix: limitare a sizeof(mac)\n- **ALTO** — drv/ndis.c:10 · OID errato · fix: usare OID_802_3_CURRENT_ADDRESS\n- MEDIO: nome poco chiaro in util.c:3',
    );
    expect(r.verdict).toBe('ISSUES');
    expect(r.blocking).toBe(true);
    expect(r.issues.map((i) => i.severity)).toEqual(['CRITICO', 'ALTO', 'MEDIO']);
    expect(r.issues[0].location).toBe('src/net.c:42');
    expect(parseAuditReport('## Verdetto: ISSUES\n- MEDIO · a.c:1 · naming').blocking).toBe(false);
  });
  it('accepts English severities, ignores prose that merely starts with a severity word, trusts specific lines over a PASS headline', () => {
    expect(parseAuditReport('Verdetto: ISSUES\n1. High: null deref in a.ts:3 when list is empty').issues[0]?.severity).toBe('ALTO');
    expect(parseAuditReport('## Verdetto: PASS\nAlto livello di copertura dei requisiti.\nMedia complessità.').issues).toEqual([]);
    const contradictory = parseAuditReport('## Verdetto: PASS\n- CRITICO · a.c:1 · ritorna sempre 0 · fix: sommare');
    expect(contradictory.blocking).toBe(true);
  });
});

describe('Fresh-Eyes Auditor sub-agent (isolated, read-only, mock on port 0)', () => {
  let mock: MockLlama;
  let root: string;
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(() => {
    mock.requests.length = 0;
    if (root) removeDir(root);
  });
  const run = (goal: string) => {
    root = makeTempDir('auditor');
    fs.writeFileSync(path.join(root, 'goal.c'), 'int add(int a, int b) {\n  return 0;\n}\n');
    return runFreshEyesAudit({
      goal,
      round: 1,
      files: [{ file: 'goal.c', added: 3, deleted: 0 }],
      diff: '--- a/goal.c\n+++ b/goal.c\n+int add(int a, int b) {',
      commands: [{ command: 'gcc -c goal.c', ok: true, tail: 'ExitCode: 0' }],
      stubHits: [],
      baseUrl: mock.url,
      nCtx: 16384,
      root,
      settings: { ...DEFAULT_SETTINGS },
      git: new GitService({ getRoot: () => root, setRoot: () => undefined }),
      think: 'auto',
      signal: new AbortController().signal,
    });
  };

  it('gets a clean context with ONLY goal, files, diff, build outcome and stub hits, and read-only tools', async () => {
    const r = await run('[[audit-issues-once]] somma due interi');
    expect(r.verdict).toBe('ISSUES');
    expect(r.blocking).toBe(true);
    expect(r.issues[0]).toMatchObject({ severity: 'CRITICO', location: 'goal.c:1' });
    expect(r.filesRead).toEqual(['goal.c']);
    const first = mock.requests[0];
    expect(first.messages).toHaveLength(2); // system + one user message: no main-agent history
    expect(String(first.messages[0].content)).toContain(AUDITOR_MARKER);
    const user = String(first.messages[1].content);
    for (const part of ['somma due interi', 'Round Fresh-Eyes: 1/2', 'goal.c (+3 −0)', 'gcc -c goal.c', '+int add(int a, int b) {', 'SEGNAPOSTO']) expect(user).toContain(part);
    const toolNames = (first.tools ?? []).map((t) => t.function.name);
    expect(toolNames.length).toBeGreaterThan(0);
    expect(toolNames.every((n) => AUDITOR_TOOLS.includes(n))).toBe(true);
    expect(toolNames).not.toContain('write_file');
    expect(toolNames).not.toContain('run_command');
    // Test-Time Compute: the reviewer reasons on every step
    expect(mock.requests.every((q) => q.chat_template_kwargs?.enable_thinking === true)).toBe(true);
  });

  it('refuses mutating tools even if the model asks for them', async () => {
    const r = await run('[[audit-write]] obiettivo');
    expect(r.verdict).toBe('PASS');
    expect(fs.existsSync(path.join(root, 'pwned.txt'))).toBe(false);
    const toolMsg = mock.requests[1].messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toMatch(/non consentito/);
  });

  it('builds a compact fix prompt carrying only blocking issues + stub hits and the completion marker', () => {
    const p = buildAuditFixPrompt({
      goal: 'G',
      round: 1,
      issues: [
        { severity: 'CRITICO', location: 'a.c:1', text: 'a.c:1 · ritorna 0 · fix: sommare' },
        { severity: 'MEDIO', location: null, text: 'naming' },
      ],
      stubHits: [{ file: 'a.c', line: 2, text: '// TODO', kind: 'marker' }],
      goalCompleteMarker: GOAL_COMPLETE,
    });
    expect(p).toContain(AUDIT_FIX_MARKER);
    expect(p).toContain(`round 1/${AUDITOR_MAX_ROUNDS}`);
    expect(p).toContain('CRITICO · a.c:1');
    expect(p).toContain('a.c:2');
    expect(p).toContain('MEDIO (facoltativo)');
    expect(p).toContain(GOAL_COMPLETE);
    expect(buildAuditorUserMessage({ goal: 'G', round: 2, files: [], diff: '', commands: [], stubHits: [] })).toContain('nessun comando di build/test');
  });
});

describe('/goal + Fresh-Eyes gate end-to-end (mock on port 0)', () => {
  let mock: MockLlama;
  const harnesses: Harness[] = [];
  beforeAll(async () => {
    mock = await startMockLlama({ port: 0 });
  });
  afterAll(async () => {
    await mock.close();
  });
  afterEach(() => {
    while (harnesses.length) harnesses.pop()?.cleanup();
    mock.requests.length = 0;
  });
  const setup = (overrides: Parameters<typeof createHarness>[1] = {}): Harness => {
    const h = createHarness(mock, { goalAutoApprove: true, ...overrides });
    harnesses.push(h);
    return h;
  };
  const auditorRounds = () =>
    mock.requests
      .filter((r) => String(r.messages[0]?.content ?? '').includes(AUDITOR_MARKER))
      .map((r) => Number(/Round Fresh-Eyes: (\d+)\//.exec(String(r.messages[1]?.content ?? ''))?.[1]));
  const auditCards = (h: Harness) => h.tools().filter((t) => t.tool === 'fresh_eyes_audit');
  const userTexts = () => mock.requests.flatMap((r) => r.messages.filter((m) => m.role === 'user').map((m) => String(m.content)));

  it('PASS on the first round: GOAL_COMPLETE accepted at once, with a clean audit card', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] crea goal.txt');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 2 });
    expect(new Set(auditorRounds())).toEqual(new Set([1]));
    expect(auditCards(h)).toHaveLength(1);
    expect(auditCards(h)[0]).toMatchObject({ status: 'done' });
    expect(auditCards(h)[0].output).toContain('verdetto: PASS');
  });

  it('ISSUES → fix → PASS: the runner refuses GOAL_COMPLETE, injects the report, the coder fixes and the audit is re-run', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-issues-once]] crea goal.txt');
    const goal = h.runner.getState().goal;
    expect(goal).toMatchObject({ phase: 'done', cycle: 3 }); // work+COMPLETE, self-audit+COMPLETE (refused), fix+COMPLETE (accepted)
    expect([...new Set(auditorRounds())]).toEqual([1, 2]);
    const fix = userTexts().find((t) => t.includes(AUDIT_FIX_MARKER));
    expect(fix).toBeDefined();
    expect(fix).toContain('MOCK-AUDIT-BUG');
    expect(fix).toContain('round 1/2');
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'done']);
    expect(h.messages().some((m) => m.kind === 'system' && /GOAL_COMPLETE rifiutato/.test(m.text))).toBe(true);
  });

  it('never runs more than AUDITOR_MAX_ROUNDS reviewer rounds per goal (no infinite loops)', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-issues-always]] crea goal.txt');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 4 });
    expect([...new Set(auditorRounds())]).toEqual([1, 2]);
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'error']);
  });

  it('MEDIO-only findings do not block completion', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-medio]] crea goal.txt');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 2 });
    expect(userTexts().some((t) => t.includes(AUDIT_FIX_MARKER))).toBe(false);
  });

  it('opt-out (goalFreshEyesAudit: false) skips the reviewer entirely', async () => {
    const h = setup({ goalFreshEyesAudit: false });
    await h.runner.submit('/goal [[goal]] [[audit-issues-always]] crea goal.txt');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 2 });
    expect(auditorRounds()).toEqual([]);
    expect(auditCards(h)).toHaveLength(0);
  });

  it('stub gate inside a /goal turn: a TODO left in goal.c blocks GOAL_COMPLETE until the real code is written', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal-stub]] scrivi add() in goal.c');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 2 });
    const gate = userTexts().find((t) => t.includes(STUB_GATE_MARKER));
    expect(gate).toContain('goal.c:2');
    expect(h.read('goal.c')).toBe('int add(int a, int b) {\n  return a + b;\n}\n');
    expect(auditCards(h).at(-1)?.status).toBe('done');
  });

  it('stubs that survive the turn gate make the Fresh-Eyes gate refuse completion (bounded by the round limit)', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal-stub-stubborn]] scrivi add() in goal.c');
    const state = h.runner.getState();
    expect(state.goal?.phase).toBe('done');
    expect(userTexts().filter((t) => t.includes(STUB_GATE_MARKER)).length).toBeGreaterThan(0);
    const fixes = userTexts().filter((t) => t.includes(AUDIT_FIX_MARKER));
    expect(fixes.length).toBeGreaterThan(0);
    expect(fixes[0]).toContain('goal.c:2');
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'error']);
    expect(h.messages().some((m) => m.kind === 'system' && /round esauriti/.test(m.text))).toBe(true);
  });

  it('stub gate in a normal coding turn: closure is blocked until the not-implemented throw is replaced', async () => {
    const h = setup();
    await h.runner.submit('[[write-stub]] crea la funzione add');
    const gate = userTexts().find((t) => t.includes(STUB_GATE_MARKER));
    expect(gate).toContain('src/calc.ts:2');
    expect(h.read('src/calc.ts')).toBe('export function add(a: number, b: number): number {\n  return a + b;\n}\n');
  });
});
