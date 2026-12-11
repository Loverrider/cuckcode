// Pillar 3: deterministic anti-stub scanner + isolated read-only Fresh-Eyes Auditor wired into /goal.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AUDIT_FIX_MARKER,
  AUDITOR_MARKER,
  AUDITOR_MAX_ROUNDS,
  AUDITOR_TOOLS,
  auditorDefaultMaxSteps,
  buildAuditFixPrompt,
  buildAuditorSystemPrompt,
  buildSymbolIndex,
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
import type { SystemMessage } from '../src/shared/types';
import { GitService } from '../src/main/services/git-service';
import { DEFAULT_SETTINGS } from '../src/main/services/settings-store';
import { createHarness, makeTempDir, removeDir, startMockLlama, type Harness, type MockLlama } from './helpers/harness';
import { startScriptedMock } from './helpers/scripted-mock';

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

describe('anti-mockup scanner + no-op bodies (deterministic, 0 GPU)', () => {
  const kinds = (hits: Array<{ line: number; kind: string }>) => hits.map((h) => `${h.line}:${h.kind}`);

  it('flags comments that admit simulated/fake/demo data or "for safety/stability" downgrades (EN + IT)', () => {
    const c = [
      '#include "adapter.h"', // 1
      '/* Mock data only: the real adapter list is not queried */', // 2
      'static int count = 0; // dummy value for the status panel', // 3
      '// For stability we only simulate the link reset', // 4
      '// Hardware write skipped for safety', // 5
      'int mode; // demo mode', // 6
      '// returns a placeholder value until the device answers', // 7
      '// Simplified version of the handshake', // 8
      '// simulation only, nothing reaches the adapter', // 9
    ].join('\n');
    expect(kinds(scanTextForStubs('src/net/adapter.c', c))).toEqual(['2:mockup', '3:mockup', '4:mockup', '5:mockup', '6:mockup', '7:mockup', '8:mockup', '9:mockup']);
    const ts = [
      '// fake data for the dashboard', // 1
      'const cache = new Map(); // in-memory only, never written to the device', // 2
      '// dati fittizi per la schermata di stato', // 3
      '// Omesso per sicurezza: niente accesso al buffer reale', // 4
      '// Per stabilità ci limitiamo a leggere un valore costante', // 5
    ].join('\n');
    expect(kinds(scanTextForStubs('src/core/service.ts', ts))).toEqual(['1:mockup', '2:mockup', '3:mockup', '4:mockup', '5:mockup']);
    expect(lines(scanTextForStubs('tool.py', 'def f():\n    # mocked response only\n    return {"ok": 1}\n'))).toEqual([2]);
  });

  it('has no false positives on legitimate technical comments, identifiers and strings', () => {
    const src = [
      "import { createMockApi } from './mock-api';",
      '// mock-api.ts is the test double used by the renderer',
      '// The fake flag tells the parser to skip checksum validation.',
      '// Mock the clock through the injected provider.',
      '// Sets the input placeholder value shown when the field is empty.',
      '// Keeps the response cache in memory between requests.',
      '// Simulation step size in ms.',
      '// Telemetry disabled for performance.',
      '// See the demo of the API in the docs.',
      "const placeholder = 'Search';",
      "const label = 'mock data only';",
      'const fakeTimers = useFakeTimers(); // stable ordering for safety checks',
    ].join('\n');
    expect(scanTextForStubs('src/core/service.ts', src)).toEqual([]);
  });

  it('never scans test/fixture files, even with mockup comments', () => {
    const root = makeTempDir('mockscan');
    try {
      fs.mkdirSync(path.join(root, 'tests'));
      fs.mkdirSync(path.join(root, 'src'));
      const body = '// mock data only\nint read_frame(char *buf) { return 0; }\n';
      fs.writeFileSync(path.join(root, 'tests', 'adapter.c'), body);
      fs.writeFileSync(path.join(root, 'src', 'adapter.test.ts'), '// fake data only\nexport function read(buf: Uint8Array) { return 0; }\n');
      fs.writeFileSync(path.join(root, 'src', 'adapter.c'), body);
      fs.writeFileSync(path.join(root, 'src', 'mock-api.ts'), '// mock data only for the browser preview\nexport function read(buf: Uint8Array) { return 0; }\n// TODO: real event bus\n');
      expect(kinds(scanForStubs(root, ['tests/adapter.c', 'src/adapter.test.ts', 'src/adapter.c']))).toEqual(['1:mockup', '2:noop-body']);
      // A module whose name declares it is a mock keeps marker scanning but not the mockup/no-op rules.
      expect(kinds(scanForStubs(root, ['src/mock-api.ts']))).toEqual(['3:marker']);
      expect(scanTextForStubs('src/mockingbird.ts', '// mock data only').map((h) => h.kind)).toEqual(['mockup']);
    } finally {
      removeDir(root);
    }
  });

  it('flags C empty shells: ignored output/IRP/buffer params and excuse-only bodies, not getters or empty callbacks', () => {
    const c = [
      'NTSTATUS', // 1
      'device_handler(', // 2  <- unused IRP, returns success
      '    _In_ PDEVICE_OBJECT DeviceObject,', // 3
      '    _Inout_ PIRP Irp', // 4
      '    )', // 5
      '{', // 6
      '    UNREFERENCED_PARAMETER(DeviceObject);', // 7
      '    UNREFERENCED_PARAMETER(Irp);', // 8
      '    return STATUS_SUCCESS;', // 9
      '}', // 10
      'int read_frame(unsigned char *buf, size_t len) { return 0; }', // 11 <- buffer ignored
      'int reset_link(void)', // 12 <- excuse comment + constant
      '{', // 13
      '    /* hardware reset not wired in this build */', // 14
      '    return 0;', // 15
      '}', // 16
      'int get_count(void) { return 0; }', // 17 getter: fine
      'static void on_idle(void *arg) {}', // 18 empty callback: fine
      'int write_frame(const unsigned char *buf, size_t len) {', // 19 real body: fine
      '    return send_bytes(buf, len);', // 20
      '}', // 21
      'int noop_sink(char *buf) { return 0; }', // 22 explicit null object: fine
      'int drop_frame(char *_buf) { return 0; }', // 23 intentionally unused: fine
      'int main(void) { if (ready()) { return 0; } return 1; }', // 24
    ].join('\n');
    const hits = scanTextForStubs('src/net/adapter.c', c);
    expect(kinds(hits)).toEqual(['2:noop-body', '11:noop-body', '12:noop-body']);
    expect(hits[0].text).toBe('device_handler(');
    expect(buildStubGatePrompt(hits)).toMatch(/guscio vuoto/);
  });

  it('flags TS/JS and Python empty shells with conservative exclusions', () => {
    const ts = [
      'export function readPacket(buf: Uint8Array, len: number): number {', // 1
      '  return 0;', // 2
      '}', // 3
      'export async function syncDevices(): Promise<boolean> {', // 4
      '  // simulated: the device API is not called', // 5
      '  return true;', // 6
      '}', // 7
      'export function getVersion(): string {', // 8
      "  return '1.0';", // 9
      '}', // 10
      'export const onTick = (ctx: Ctx) => {};', // 11
      'class Store {', // 12
      '  constructor(private ctx: Ctx) {}', // 13
      '  dispose(): void {}', // 14
      '  flush(out: Writer): boolean { return true; }', // 15
      '  override render(ctx: Ctx): void {}', // 16
      '  handle(ctx: Ctx): number { return ctx.count + 1; }', // 17
      '}', // 18
    ].join('\n');
    expect(kinds(scanTextForStubs('src/core/service.ts', ts))).toEqual(['1:noop-body', '4:noop-body', '15:noop-body']);
    const py = [
      'def read_block(self, buf):', // 1
      '    return 0', // 2
      'def connect():', // 3
      '    """Simulated connection (no real socket)."""', // 4
      '    return True', // 5
      'def name(self):', // 6
      '    return None', // 7
      'class Proto(Protocol):', // 8
      '    def write(self, buf): ...', // 9
      '    @abstractmethod', // 10
      '    def fill(self, out):', // 11
      '        pass', // 12
      '    def drop(self, _buf):', // 13
      '        pass', // 14
      '    def copy(self, buf):', // 15
      '        self.data = bytes(buf)', // 16
    ].join('\n');
    expect(kinds(scanTextForStubs('src/core/service.py', py))).toEqual(['1:noop-body', '3:noop-body']);
  });

  it('reports no-op bodies only for new or changed functions (baseline)', () => {
    const before = 'int read_frame(char *buf) {\n  return recv_bytes(buf);\n}\nint legacy(char *out) {\n  return 0;\n}\nint other(void) {\n  return 0;\n}\n';
    const added = `${before}int fill(char *out) {\n  return 0;\n}\n`;
    expect(kinds(scanTextForStubs('src/core/service.c', added, before))).toEqual(['10:noop-body']);
    // An existing function whose real body was replaced by `return 0;` is flagged even if `return 0;` exists elsewhere.
    const gutted = before.replace('  return recv_bytes(buf);', '  return 0;');
    expect(kinds(scanTextForStubs('src/core/service.c', gutted, before))).toEqual(['1:noop-body']);
    expect(scanTextForStubs('src/core/service.c', before, before)).toEqual([]);
  });

  it('no mockup/no-op false positives on the cuckCoDe codebase itself', () => {
    const srcRoot = path.resolve(__dirname, '..', 'src');
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const files = walk(srcRoot).filter((f) => isStubScannableFile(path.relative(srcRoot, f)));
    expect(files.length).toBeGreaterThan(20);
    const hits = files.flatMap((f) =>
      scanTextForStubs(path.relative(srcRoot, f), fs.readFileSync(f, 'utf8')).filter((h) => h.kind === 'mockup' || h.kind === 'noop-body'),
    );
    expect(hits).toEqual([]);
  });
});

describe('buildSymbolIndex (deterministic, 0 GPU)', () => {
  it('lists definitions with line numbers for C, TS, Python, Rust and Go; skips statements, missing, vendored and non-code files', () => {
    const root = makeTempDir('symidx');
    try {
      const w = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
      };
      w(
        'src/net/adapter.c',
        [
          '#include "adapter.h"', // 1
          'typedef struct frame_hdr {', // 2
          '  int len;', // 3
          '} frame_hdr;', // 4
          'NTSTATUS', // 5
          'device_handler(', // 6
          '    _In_ PDEVICE_OBJECT DeviceObject,', // 7
          '    _Inout_ PIRP Irp)', // 8
          '{', // 9
          '    if (Irp == NULL) {', // 10
          '        return STATUS_INVALID_PARAMETER;', // 11
          '    }', // 12
          '    return complete_request(Irp,', // 13
          '        STATUS_SUCCESS);', // 14
          '}', // 15
          'static int read_frame(unsigned char *buf, size_t len) {', // 16
          '    return recv_bytes(buf, len);', // 17
          '}', // 18
          'int send_frame(const unsigned char *buf, size_t len);', // 19 prototype: skipped
        ].join('\n'),
      );
      w(
        'src/core/service.ts',
        [
          'export interface ServiceState {', // 1
          '  running: boolean;', // 2
          '}', // 3
          'export class NetService {', // 4
          '  async start(port: number): Promise<void> {', // 5
          '    await this.bind(port);', // 6
          '  }', // 7
          '}', // 8
          'export const toHex = (n: number) => n.toString(16);', // 9
          'export function parseFrame(buf: Uint8Array): number {', // 10
          '  return buf.length;', // 11
          '}', // 12
        ].join('\n'),
      );
      w('tools/probe.py', 'class Probe:\n    def read(self, buf):\n        return len(buf)\n\nasync def main():\n    pass\n');
      w('src/lib.rs', 'pub struct Ring {\n    head: usize,\n}\npub fn push(r: &mut Ring) {\n    r.head += 1;\n}\n');
      w('cmd/main.go', 'package main\n\ntype Server struct{}\n\nfunc (s *Server) Run() error {\n\treturn nil\n}\n');
      w('README.md', '# function fake() {}');
      w('node_modules/x/index.js', 'function vendored() {}');
      const idx = buildSymbolIndex(root, ['src/net/adapter.c', 'src/core/service.ts', 'tools/probe.py', 'src/lib.rs', 'cmd/main.go', 'README.md', 'node_modules/x/index.js', 'missing.c']);
      expect(idx.split('\n')).toEqual([
        '- src/net/adapter.c: struct frame_hdr:2, device_handler():6, read_frame():16',
        '- src/core/service.ts: interface ServiceState:1, class NetService:4, start():5, toHex():9, parseFrame():10',
        '- tools/probe.py: class Probe:1, read():2, main():5',
        '- src/lib.rs: struct Ring:1, push():4',
        '- cmd/main.go: type Server:3, Run():5',
      ]);
    } finally {
      removeDir(root);
    }
  });

  it('caps symbols per file (25, with a "+N" counter) and the total size', () => {
    const root = makeTempDir('symidx');
    try {
      fs.writeFileSync(path.join(root, 'many.ts'), Array.from({ length: 40 }, (_, i) => `export function f${i}(): number {\n  return ${i};\n}`).join('\n'));
      const idx = buildSymbolIndex(root, ['many.ts']);
      expect(idx.match(/f\d+\(\)/g)).toHaveLength(25);
      expect(idx.endsWith('… +15')).toBe(true);
      const short = buildSymbolIndex(root, ['many.ts'], 60);
      expect(short.length).toBeLessThanOrEqual(60);
      expect(short.startsWith('- many.ts: f0():1')).toBe(true);
      expect(short.endsWith(' …')).toBe(true);
    } finally {
      removeDir(root);
    }
  });
});

describe('parseAuditReport', () => {
  it('PASS without issues is not blocking', () => {
    expect(parseAuditReport('## Verdetto: PASS\nNessun problema concreto.')).toEqual({
      verdict: 'PASS',
      issues: [],
      blocking: false,
      coverage: [],
      missingCoverageSection: true,
    });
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

describe('parseAuditReport — requirement coverage matrix (anti false PASS)', () => {
  const report = (rows: string[], verdict = 'PASS', extra: string[] = []) =>
    ['## Copertura Requisiti', ...rows, `## Verdetto: ${verdict}`, ...extra].join('\n');
  const REAL = '- [IMPLEMENTATO] · pannello di stato · src/ui/panel.ts:12 · legge lo stato reale dal servizio';

  it('PASS + a MOCKUP row → ISSUES, blocking, synthesized CRITICO issue with location', () => {
    const r = parseAuditReport(report([REAL, '- [MOCKUP] · lettura del buffer del dispositivo · src/core/service.c:40 · restituisce dati fittizi locali']));
    expect(r.verdict).toBe('ISSUES');
    expect(r.blocking).toBe(true);
    expect(r.missingCoverageSection).toBe(false);
    expect(r.coverage.map((c) => c.status)).toEqual(['IMPLEMENTATO', 'MOCKUP']);
    expect(r.coverage[1]).toEqual({ status: 'MOCKUP', requirement: 'lettura del buffer del dispositivo', evidence: 'src/core/service.c:40 · restituisce dati fittizi locali' });
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ severity: 'CRITICO', location: 'src/core/service.c:40', source: 'coverage' });
    expect(r.issues[0].text).toContain('lettura del buffer del dispositivo');
  });

  it('PASS + a MANCANTE row → ISSUES, blocking, CRITICO', () => {
    const r = parseAuditReport(report([REAL, '- [MANCANTE] · modulo di rete src/net/adapter.c · assente · nessuna chiamata reale']));
    expect(r).toMatchObject({ verdict: 'ISSUES', blocking: true });
    expect(r.issues.map((i) => i.severity)).toEqual(['CRITICO']);
  });

  it('PASS + a PARZIALE row → ISSUES, blocking, ALTO', () => {
    const r = parseAuditReport(report([REAL, '- [PARZIALE] · esportazione del report · src/core/export.ts:7 · manca il formato CSV']));
    expect(r).toMatchObject({ verdict: 'ISSUES', blocking: true });
    expect(r.issues).toEqual([expect.objectContaining({ severity: 'ALTO', location: 'src/core/export.ts:7', source: 'coverage' })]);
  });

  it('all IMPLEMENTATO + PASS → not blocking', () => {
    const r = parseAuditReport(report([REAL, '- [IMPLEMENTATO] · invio dei pacchetti · src/net/adapter.c:88 · write reale sul socket']));
    expect(r).toEqual({ verdict: 'PASS', issues: [], blocking: false, coverage: [expect.any(Object), expect.any(Object)], missingCoverageSection: false });
  });

  it('accepts English aliases and markdown variants (bold, plain inside the section, tables)', () => {
    const r = parseAuditReport(
      report([
        '- **MISSING**: modulo di esportazione · assente',
        '- [MOCK] · grafico in tempo reale · src/ui/chart.ts:5 · valori casuali',
        '- PARTIAL · gestione errori · src/core/service.c:12 · solo un caso',
        '- [IMPLEMENTED] · avvio del servizio · src/core/service.c:3 · ok',
        '**SIMULATED:** lettura sensori · src/core/sensors.c:9',
        '| FAKE | storico eventi | src/core/history.ts:2 |',
        '| --- | --- | --- |',
      ]),
    );
    expect(r.coverage.map((c) => c.status)).toEqual(['MANCANTE', 'MOCKUP', 'PARZIALE', 'IMPLEMENTATO', 'MOCKUP', 'MOCKUP']);
    expect(r.coverage[0].requirement).toBe('modulo di esportazione');
    expect(r.coverage[5]).toMatchObject({ requirement: 'storico eventi', evidence: 'src/core/history.ts:2' });
    expect(r.issues.map((i) => i.severity)).toEqual(['CRITICO', 'CRITICO', 'ALTO', 'CRITICO', 'CRITICO']);
    expect(r.blocking).toBe(true);
  });

  it('does not duplicate a coverage gap already reported as a CRITICO/ALTO issue', () => {
    const r = parseAuditReport(
      report(['- [MOCKUP] · lettura del buffer del dispositivo · src/core/service.c:40 · dati fittizi'], 'ISSUES', [
        '- CRITICO · src/core/service.c:40 · il buffer non viene mai letto · fix: chiamare la API reale',
      ]),
    );
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0].source).toBeUndefined();
  });

  it('ignores the echoed template line and bare status words in prose outside the section', () => {
    const r = parseAuditReport(
      '## Copertura Requisiti\n- [IMPLEMENTATO|PARZIALE|MOCKUP|MANCANTE] · <requisito> · <path:riga oppure assente>\n## Verdetto: PASS\nMissing: nessun requisito.\nPartial: no.',
    );
    expect(r.coverage).toEqual([]);
    expect(r).toMatchObject({ verdict: 'PASS', blocking: false, missingCoverageSection: false });
  });

  it('legacy report without the section: flagged as missing, blocking only with requireCoverage', () => {
    const legacy = '## Verdetto: PASS\nNessun problema concreto.';
    expect(parseAuditReport(legacy)).toMatchObject({ blocking: false, missingCoverageSection: true, verdict: 'PASS' });
    const strict = parseAuditReport(legacy, { requireCoverage: true });
    expect(strict).toMatchObject({ verdict: 'ISSUES', blocking: true, missingCoverageSection: true });
    expect(strict.issues[0]).toMatchObject({ severity: 'ALTO', source: 'coverage' });
    expect(parseAuditReport(report([REAL]), { requireCoverage: true }).blocking).toBe(false);
    // an unreadable answer with no verdict at all is not a PASS: it stays UNKNOWN (the runner treats it as a reviewer failure)
    expect(parseAuditReport('Obiettivo raggiunto.', { requireCoverage: true })).toMatchObject({ verdict: 'UNKNOWN', blocking: false, issues: [] });
  });

  it('fix prompt lists uncovered/mocked requirements in a dedicated section before the bugs', () => {
    const parsed = parseAuditReport(
      report([REAL, '- [MOCKUP] · lettura del buffer · src/core/service.c:40 · dati fittizi', '- [MANCANTE] · modulo di rete · assente'], 'ISSUES', [
        '- ALTO · src/ui/panel.ts:30 · null deref sullo stato · fix: controllare null',
      ]),
    );
    const p = buildAuditFixPrompt({ goal: 'G', round: 1, issues: parsed.issues, stubHits: [], goalCompleteMarker: GOAL_COMPLETE, coverage: parsed.coverage });
    const section = p.indexOf('Requisiti non coperti o simulati (OBBLIGATORIO implementarli realmente, vietate scorciatoie o mockup):');
    expect(section).toBeGreaterThan(0);
    expect(p).toContain('- [MOCKUP] lettura del buffer · src/core/service.c:40 · dati fittizi');
    expect(p).toContain('- [MANCANTE] modulo di rete · assente');
    expect(p).not.toContain('[IMPLEMENTATO]');
    expect(p.indexOf('ALTO · src/ui/panel.ts:30')).toBeGreaterThan(section);
    expect(p).not.toContain('Requisito MOCKUP:'); // synthesized issues are not repeated in the bug list
    // Without the matrix (legacy caller) the synthesized issues still reach the coder as blocking bugs.
    const legacy = buildAuditFixPrompt({ goal: 'G', round: 1, issues: parsed.issues, stubHits: [], goalCompleteMarker: GOAL_COMPLETE });
    expect(legacy).toContain('CRITICO · Requisito MOCKUP: lettura del buffer');
    expect(legacy).not.toContain('Requisiti non coperti');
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
    for (const part of ['somma due interi', `Round Fresh-Eyes: 1/${AUDITOR_MAX_ROUNDS}`, 'goal.c (+3 −0)', 'gcc -c goal.c', '+int add(int a, int b) {', 'SEGNAPOSTO']) expect(user).toContain(part);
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

  it('passes the tracked checklist and the symbol index to the reviewer; adaptive step budget', async () => {
    root = makeTempDir('auditor');
    const seen: number[] = [];
    const base = {
      goal: 'integra il servizio di rete',
      round: 1,
      diff: '',
      commands: [],
      stubHits: [],
      baseUrl: mock.url,
      nCtx: 16384,
      root,
      settings: { ...DEFAULT_SETTINGS },
      git: new GitService({ getRoot: () => root, setRoot: () => undefined }),
      think: 'auto' as const,
      signal: new AbortController().signal,
      onProgress: (p: { maxSteps: number }) => seen.push(p.maxSteps),
    };
    const many = Array.from({ length: 9 }, (_, i) => ({ file: `src/m${i}.c`, added: 1, deleted: 0 }));
    const r = await runFreshEyesAudit({
      ...base,
      files: many,
      todos: [
        { title: 'Lettura reale del buffer del dispositivo', status: 'done' },
        { title: 'Pannello di stato collegato al servizio', status: 'pending' },
      ],
      symbolIndex: 'src/net/adapter.c: device_handler(), read_frame()\nsrc/core/service.c: service_start()',
    });
    expect(r.verdict).toBe('PASS');
    expect(r.missingCoverageSection).toBe(false);
    expect(r.coverage[0]?.status).toBe('IMPLEMENTATO');
    const user = String(mock.requests[0].messages[1].content);
    expect(user).toContain('CHECKLIST / REQUISITI TRACCIATI (2)');
    expect(user).toContain('- [done] Lettura reale del buffer del dispositivo');
    expect(user).toContain('- [pending] Pannello di stato collegato al servizio');
    expect(user).toContain('INDICE SIMBOLI DEI FILE TOCCATI:');
    expect(user).toContain('device_handler(), read_frame()');
    expect(String(mock.requests[0].messages[0].content)).toContain('## Copertura Requisiti');
    expect(seen[0]).toBe(12);
    mock.requests.length = 0;
    await runFreshEyesAudit({ ...base, files: [{ file: 'a.c', added: 1, deleted: 0 }] });
    expect(seen.at(-1)).toBe(7);
    expect(String(mock.requests[0].messages[1].content)).not.toContain('CHECKLIST');
    expect(String(mock.requests[0].messages[1].content)).not.toContain('INDICE SIMBOLI');
    await runFreshEyesAudit({ ...base, files: [], maxSteps: 99 });
    expect(seen.at(-1)).toBe(14);
    expect([0, 1, 3, 6, 20].map(auditorDefaultMaxSteps)).toEqual([7, 7, 9, 12, 12]);
  });

  it('requireCoverage: a report without the coverage section is sent back once, then blocks', async () => {
    root = makeTempDir('auditor');
    const audit = (goal: string) =>
      runFreshEyesAudit({
        goal,
        round: 1,
        files: [{ file: 'a.c', added: 1, deleted: 0 }],
        diff: '',
        commands: [],
        stubHits: [],
        baseUrl: mock.url,
        nCtx: 16384,
        root,
        settings: { ...DEFAULT_SETTINGS },
        git: new GitService({ getRoot: () => root, setRoot: () => undefined }),
        think: 'auto',
        signal: new AbortController().signal,
        requireCoverage: true,
      });
    // a report WITH the matrix is accepted at once (no reformat request)
    const ok = await audit('integra il servizio di rete');
    expect(mock.requests).toHaveLength(1);
    expect(ok).toMatchObject({ verdict: 'PASS', blocking: false, missingCoverageSection: false });
    mock.requests.length = 0;
    const r = await runFreshEyesAudit({
      goal: '[[audit-legacy]] integra il servizio di rete',
      round: 1,
      files: [{ file: 'a.c', added: 1, deleted: 0 }],
      diff: '',
      commands: [],
      stubHits: [],
      baseUrl: mock.url,
      nCtx: 16384,
      root,
      settings: { ...DEFAULT_SETTINGS },
      git: new GitService({ getRoot: () => root, setRoot: () => undefined }),
      think: 'auto',
      signal: new AbortController().signal,
      requireCoverage: true,
    });
    expect(mock.requests).toHaveLength(2);
    const retry = mock.requests[1].messages;
    expect(String(retry.at(-1)?.content)).toContain('Copertura Requisiti');
    expect(mock.requests[1].tools ?? []).toEqual([]);
    expect(r).toMatchObject({ verdict: 'ISSUES', blocking: true, missingCoverageSection: true });
  });

  it('an empty or cut-off reasoning verdict gets one direct (no-think, tool-less) retry instead of «Nessun verdetto»', async () => {
    root = makeTempDir('auditor');
    const REPORT = [
      '## Copertura Requisiti',
      '- [PARZIALE] · cicli come #CYCLE! · src/sheet.js:99 · manca il controllo',
      '',
      '## Verdetto: ISSUES',
      '- ALTO · src/sheet.js:99 · ciclo non rilevato · fix: restituire #CYCLE!',
    ].join('\n');
    const scripted = await startScriptedMock((req) => {
      // with reasoning on, the model burns the whole budget thinking and never writes the verdict
      if (req.chat_template_kwargs?.enable_thinking === true) return { reasoning: 'penso a lungo...', text: '', finish: 'length' };
      return { text: REPORT };
    });
    try {
      const r = await runFreshEyesAudit({
        goal: 'foglio di calcolo con rilevamento cicli',
        round: 2,
        files: [{ file: 'src/sheet.js', added: 10, deleted: 0 }],
        diff: '',
        commands: [],
        stubHits: [],
        baseUrl: scripted.url,
        nCtx: 32768,
        root,
        settings: { ...DEFAULT_SETTINGS },
        git: new GitService({ getRoot: () => root, setRoot: () => undefined }),
        think: 'auto',
        signal: new AbortController().signal,
        requireCoverage: true,
        maxSteps: 2,
      });
      expect(r).toMatchObject({ verdict: 'ISSUES', blocking: true, missingCoverageSection: false });
      expect(r.report).not.toContain('Nessun verdetto');
      const direct = scripted.requests.at(-1);
      expect(direct?.chat_template_kwargs?.enable_thinking).toBe(false);
      expect(direct?.chat_template_kwargs).not.toHaveProperty('reasoning_effort');
      expect(direct?.tools ?? []).toEqual([]);
      expect(String(direct?.messages.at(-1)?.content)).toContain('Scrivi ORA il report finale');
    } finally {
      await scripted.close();
    }
  });

  it('system prompt enforces 1-to-1 coverage, anti-mockup and both report sections', () => {
    const sys = buildAuditorSystemPrompt('/ws', 10);
    for (const part of ['COPERTURA 1-A-1', 'ANTI-MOCKUP', 'MOCKUP', 'max 450 parole', '## Copertura Requisiti', '## Verdetto: PASS oppure ISSUES', 'sicurezza/stabilità']) {
      expect(sys).toContain(part);
    }
  });

  it('system prompt asks for edge cases beyond the visible tests and untouched code when the goal says ALL bugs', () => {
    // Regression (night bench "lru", 11/12): visible tests green, Fresh-Eyes PASS, yet memoize() still did not cache an
    // undefined result (`get(k) !== undefined` instead of `has(k)`) in a goal that asked to fix ALL bugs.
    const sys = buildAuditorSystemPrompt('/ws', 10);
    for (const part of ['CASI LIMITE', 'test verdi NON provano', 'undefined', 'falsy', 'funzioni NON modificate', 'TUTTI i bug']) {
      expect(sys).toContain(part);
    }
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
  const systemMsgs = (h: Harness, level?: SystemMessage['level']) =>
    h.messages().filter((m): m is SystemMessage => m.kind === 'system' && (!level || m.level === level));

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
    expect(fix).toContain(`round 1/${AUDITOR_MAX_ROUNDS}`);
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'done']);
    expect(h.messages().some((m) => m.kind === 'system' && /GOAL_COMPLETE rifiutato/.test(m.text))).toBe(true);
  });

  it('never runs more than AUDITOR_MAX_ROUNDS reviewer rounds; still blocking at the last round → goal BLOCKED, never done', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-issues-always]] crea goal.txt');
    expect(AUDITOR_MAX_ROUNDS).toBe(3);
    // work+COMPLETE, self-audit+COMPLETE (round 1 refused), fix (round 2 refused), fix (round 3 refused → reject): no 4th fix
    expect(h.runner.getState().goal).toMatchObject({ phase: 'blocked', cycle: 1 + AUDITOR_MAX_ROUNDS });
    expect([...new Set(auditorRounds())]).toEqual([1, 2, 3]);
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'error', 'error']);
    // fix prompts only for rounds 1..MAX-1 (the working-memory block makes copies of the same prompt differ: key on the round)
    const fixRounds = new Set(userTexts().filter((t) => t.includes(AUDIT_FIX_MARKER)).map((t) => /\(round (\d+)\//.exec(t)?.[1]));
    expect([...fixRounds].sort()).toEqual(['1', '2']);
    const fatal = systemMsgs(h, 'error');
    expect(fatal).toHaveLength(1);
    expect(fatal[0].text).toMatch(/round esauriti \(3\).*il goal NON è completato/s);
    expect(fatal[0].text).toContain('MOCK-AUDIT-BUG');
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
    expect(userTexts().filter((t) => t.includes(STUB_GATE_MARKER)).length).toBeGreaterThan(0);
    const fixes = userTexts().filter((t) => t.includes(AUDIT_FIX_MARKER));
    expect(fixes.length).toBeGreaterThan(0);
    expect(fixes[0]).toContain('goal.c:2');
    expect(auditCards(h).map((c) => c.status)).toEqual(Array(AUDITOR_MAX_ROUNDS).fill('error'));
    expect(state.goal?.phase).toBe('blocked');
    const fatal = systemMsgs(h, 'error').find((m) => /round esauriti/.test(m.text));
    expect(fatal?.text).toContain('goal.c:2');
  });

  it('a [MOCKUP] coverage row blocks even under "Verdetto: PASS"; accepted only once every requirement is IMPLEMENTATO', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-mockup-once]] crea goal.txt');
    expect(h.runner.getState().goal).toMatchObject({ phase: 'done', cycle: 3 });
    expect([...new Set(auditorRounds())]).toEqual([1, 2]);
    expect(auditCards(h).map((c) => c.status)).toEqual(['error', 'done']);
    const fix = userTexts().find((t) => t.includes(AUDIT_FIX_MARKER));
    expect(fix).toContain('Requisiti non coperti o simulati (OBBLIGATORIO implementarli realmente, vietate scorciatoie o mockup):');
    expect(fix).toContain('[MOCKUP] MOCK-REQ-STATO');
    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'warn' && /GOAL_COMPLETE rifiutato \(1 requisiti MOCKUP\)/.test(m.text))).toBe(true);
    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
  });

  it('a coder that keeps delivering a mockup / missing module for every round ends BLOCKED with an error banner, never done', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-mockup-always]] crea goal.txt');
    const goal = h.runner.getState().goal;
    expect(goal?.phase).toBe('blocked');
    expect(goal?.phase).not.toBe('done');
    expect([...new Set(auditorRounds())]).toEqual([1, 2, 3]);
    const fatal = systemMsgs(h, 'error');
    expect(fatal).toHaveLength(1);
    expect(fatal[0].text).toContain('[MOCKUP] MOCK-REQ-STATO');
    expect(fatal[0].text).toContain('[MANCANTE] MOCK-REQ-EXPORT');
    expect(h.messages().some((m) => m.kind === 'system' && /Fresh-Eyes Audit superato/.test(m.text))).toBe(false);
  });

  it('the reviewer receives the tracked checklist, the symbol index of the touched files and must write the coverage matrix', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal-code]] scrivi il lettore di frame in src/net/adapter.c');
    expect(h.runner.getState().goal?.phase).toBe('done');
    const req = mock.requests.find((r) => String(r.messages[0]?.content ?? '').includes(AUDITOR_MARKER));
    const user = String(req?.messages[1]?.content ?? '');
    expect(user).toContain('CHECKLIST / REQUISITI TRACCIATI (2)');
    expect(user).toMatch(/- \[\w+\] Creare goal\.txt/);
    expect(user).toMatch(/- \[\w+\] Verificare il risultato/);
    expect(user).toContain('INDICE SIMBOLI DEI FILE TOCCATI:');
    expect(user).toContain('- src/net/adapter.c: struct frame:1, read_frame():5');
    expect(String(req?.messages[0]?.content)).toContain('## Copertura Requisiti');
  });

  it('a legacy reviewer report without the coverage matrix on a non-empty change set is not a trustworthy PASS', async () => {
    const h = setup();
    await h.runner.submit('/goal [[goal]] [[audit-legacy]] crea goal.txt');
    const auditorReqs = mock.requests.filter((r) => String(r.messages[0]?.content ?? '').includes(AUDITOR_MARKER));
    // every round asks once more for the matrix (reformat request without tools) before deciding
    expect(auditorReqs.some((r) => String(r.messages.at(-1)?.content ?? '').includes('non contiene la sezione obbligatoria'))).toBe(true);
    expect(h.runner.getState().goal?.phase).toBe('blocked');
    expect(systemMsgs(h, 'error')[0]?.text).toContain('copertura');
  });

  it('a reviewer infrastructure error never blocks the goal when no stubs are left', async () => {
    const h = setup();
    const failing = await startMockLlama({ port: 0 });
    await failing.close(); // closed port: every reviewer request fails
    const runner = h.runner as unknown as { opts: { serverUrl: () => string } };
    const real = runner.opts.serverUrl;
    let auditing = false;
    runner.opts.serverUrl = () => (auditing ? failing.url : real());
    const gate = (h.runner as unknown as { freshEyesGate: (g: string, r: number, s: AbortSignal) => Promise<{ outcome: string }> }).freshEyesGate.bind(h.runner);
    auditing = true;
    const res = await gate('obiettivo', AUDITOR_MAX_ROUNDS, new AbortController().signal);
    expect(res.outcome).toBe('accept');
  });

  it('stub gate in a normal coding turn: closure is blocked until the not-implemented throw is replaced', async () => {
    const h = setup();
    await h.runner.submit('[[write-stub]] crea la funzione add');
    const gate = userTexts().find((t) => t.includes(STUB_GATE_MARKER));
    expect(gate).toContain('src/calc.ts:2');
    expect(h.read('src/calc.ts')).toBe('export function add(a: number, b: number): number {\n  return a + b;\n}\n');
  });
});
