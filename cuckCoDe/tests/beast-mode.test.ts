// Beast mode: safety guard (classifyProcesses), parsers, AI selection (scripted mock on port 0) and kill re-validation.
// NOTHING here can terminate a real process: every service gets an injected fake `kill`.
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BeastModeService,
  buildAiCandidateLines,
  classifyProcesses,
  CRITICAL_NAMES,
  isUnderDir,
  listProcessesWin,
  parseAiVerdicts,
  parseProcessList,
  propagateKeep,
  rulesVerdict,
  type BeastDeps,
  type ClassifyContext,
  type ProcInfo,
  type ProcessSnapshot,
} from '../src/main/services/beast-mode';
import type { CuckApi } from '../src/shared/ipc';
import { createMockApi } from '../src/renderer/lib/mock-api';
import { startScriptedMock, type ScriptedMock } from './helpers/scripted-mock';
import { waitFor } from './helpers/harness';

const MB = 1024 * 1024;
const CTX: ClassifyContext = {
  sessionId: 1,
  rootPids: [100, 101],
  qwenRoot: 'D:\\QWEN4',
  appDir: 'C:\\Apps\\cuckCoDe',
  systemRoot: 'C:\\Windows',
};

function mk(pid: number, name: string, path: string | null, opts: Partial<ProcInfo> & { mb?: number } = {}): ProcInfo {
  const { mb = 10, ...rest } = opts;
  return { pid, ppid: 9999, name, path, ws: mb * MB, session: 1, title: null, ...rest };
}

const DISCORD_PATH = 'C:\\Users\\u\\AppData\\Local\\Discord\\app-1\\Discord.exe';
const STEAM_PATH = 'C:\\Program Files (x86)\\Steam\\steam.exe';
const CLAUDE_PATH = 'C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\claude.exe';

/** Realistic fixture: 3 killable apps + a protected zoo. */
function baseProcs(): ProcInfo[] {
  return [
    mk(201, 'Discord.exe', DISCORD_PATH, { mb: 300, title: 'Discord | #general' }),
    mk(202, 'Discord.exe', DISCORD_PATH, { mb: 300 }),
    mk(211, 'steam.exe', STEAM_PATH, { mb: 500, title: 'Steam' }),
    mk(221, 'claude.exe', CLAUDE_PATH, { mb: 400 }),
    // protected
    mk(4, 'System', null, { session: 0 }),
    mk(300, 'svchost.exe', 'C:\\Windows\\System32\\svchost.exe', { session: 0 }),
    mk(301, 'explorer.exe', 'C:\\Windows\\explorer.exe'),
    mk(302, 'lsass.exe', 'C:\\Windows\\System32\\lsass.exe', { session: 0 }),
    mk(100, 'cuckCoDe.exe', 'C:\\Apps\\cuckCoDe\\cuckCoDe.exe', { ppid: 301 }),
    mk(101, 'cuckCoDe.exe', 'C:\\Apps\\cuckCoDe\\cuckCoDe.exe', { ppid: 100 }),
    mk(150, 'llama-server.exe', 'D:\\QWEN4\\llama.cpp\\llama-server.exe', { ppid: 400 }),
    mk(400, 'powershell.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', { ppid: 301 }),
  ];
}

const names = (c: { name: string }[]) => c.map((g) => g.name);

// ------------------------------------------------------------------ classifyProcesses: protection rules
describe('classifyProcesses: protection rules', () => {
  const classify = (procs: ProcInfo[], ctx: ClassifyContext = CTX) => classifyProcesses(procs, ctx);
  const only = (p: ProcInfo, ctx?: ClassifyContext) => classify([p], ctx);

  it('a normal user app is a candidate', () => {
    const r = only(mk(500, 'Discord.exe', DISCORD_PATH));
    expect(r.candidates).toHaveLength(1);
    expect(r.protectedCount).toBe(0);
  });

  it('protects pid 0 and 4', () => {
    expect(only(mk(0, 'Idle', DISCORD_PATH)).candidates).toHaveLength(0);
    expect(only(mk(4, 'Whatever.exe', DISCORD_PATH)).candidates).toHaveLength(0);
  });

  it('protects processes of another session', () => {
    expect(only(mk(500, 'Discord.exe', DISCORD_PATH, { session: 0 })).candidates).toHaveLength(0);
    expect(only(mk(500, 'Discord.exe', DISCORD_PATH, { session: 2 })).candidates).toHaveLength(0);
    expect(only(mk(500, 'Discord.exe', DISCORD_PATH, { session: null })).candidates).toHaveLength(0);
  });

  it('fails closed when the current session is unknown', () => {
    expect(only(mk(500, 'Discord.exe', DISCORD_PATH), { ...CTX, sessionId: null }).candidates).toHaveLength(0);
  });

  it('protects empty / null path (access denied = elevated or system)', () => {
    expect(only(mk(500, 'Discord.exe', null)).candidates).toHaveLength(0);
    expect(only(mk(500, 'Discord.exe', '')).candidates).toHaveLength(0);
    expect(only(mk(500, 'Discord.exe', '   ')).candidates).toHaveLength(0);
  });

  it('protects everything under systemRoot (case-insensitive, boundary-aware)', () => {
    expect(only(mk(500, 'tool.exe', 'C:\\Windows\\tool.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'tool.exe', 'c:\\WINDOWS\\System32\\tool.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'tool.exe', 'C:/Windows/tool.exe')).candidates).toHaveLength(0);
    // boundary: sibling folder with the same prefix is NOT the system root
    expect(only(mk(500, 'tool.exe', 'C:\\Windows-Backup\\tool.exe')).candidates).toHaveLength(1);
    expect(only(mk(500, 'tool.exe', 'C:\\WindowsApps\\tool.exe')).candidates).toHaveLength(1);
    expect(isUnderDir('C:\\Windows', 'C:\\Windows\\')).toBe(true);
  });

  it('protects every OS-critical name (with or without .exe, any case)', () => {
    for (const n of CRITICAL_NAMES) {
      expect(only(mk(500, `${n}.exe`, 'C:\\Users\\u\\evil\\x.exe')).candidates, n).toHaveLength(0);
      expect(only(mk(500, n.toUpperCase(), 'C:\\Users\\u\\evil\\x.exe')).candidates, n).toHaveLength(0);
    }
    for (const n of ['lsass', 'winlogon', 'csrss', 'dwm', 'explorer', 'svchost', 'msmpeng', 'audiodg', 'ctfmon', 'nvdisplay.container']) {
      expect(CRITICAL_NAMES.has(n), n).toBe(true);
    }
  });

  it('protects antivirus processes', () => {
    for (const n of ['avp', 'avpui', 'avastsvc', 'avastui', 'avgsvc', 'avgui', 'bdagent', 'bdservicehost', 'mbamservice', 'mbamtray', 'egui', 'ekrn', 'mcshield', 'mfemms', 'NortonUI', 'norton360']) {
      expect(only(mk(500, `${n}.exe`, 'C:\\Program Files\\AV\\x.exe')).candidates, n).toHaveLength(0);
    }
  });

  it('protects cuckcode and llama-server by name, wherever they live', () => {
    expect(only(mk(500, 'cuckCoDe.exe', 'E:\\elsewhere\\cuckCoDe.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'llama-server.exe', 'E:\\elsewhere\\llama-server.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'LLAMA-SERVER', 'E:\\elsewhere\\x.exe')).candidates).toHaveLength(0);
  });

  it('protects anything under qwenRoot and appDir (boundary-aware); null qwenRoot protects nothing extra', () => {
    expect(only(mk(500, 'helper.exe', 'D:\\QWEN4\\agent\\helper.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'helper.exe', 'd:\\qwen4\\helper.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'helper.exe', 'C:\\Apps\\cuckCoDe\\resources\\helper.exe')).candidates).toHaveLength(0);
    expect(only(mk(500, 'helper.exe', 'D:\\QWEN4-old\\helper.exe')).candidates).toHaveLength(1);
    expect(only(mk(500, 'helper.exe', 'D:\\QWEN4\\helper.exe'), { ...CTX, qwenRoot: null }).candidates).toHaveLength(1);
  });

  it('protects roots, their descendants and their ancestors (portable launcher, terminal, run_command children)', () => {
    const procs: ProcInfo[] = [
      mk(100, 'electron.exe', 'C:\\x\\electron.exe', { ppid: 50 }), // root (self)
      mk(50, 'launcher.exe', 'C:\\x\\launcher.exe', { ppid: 40 }), // ancestor
      mk(40, 'terminal.exe', 'C:\\x\\terminal.exe', { ppid: 9999 }), // ancestor of ancestor
      mk(60, 'node.exe', 'C:\\x\\node.exe', { ppid: 100 }), // child
      mk(61, 'npm.exe', 'C:\\x\\npm.exe', { ppid: 60 }), // grandchild
      mk(70, 'unrelated.exe', 'C:\\x\\unrelated.exe', { ppid: 9999 }),
    ];
    const r = classifyProcesses(procs, { ...CTX, rootPids: [100] });
    expect(names(r.candidates)).toEqual(['unrelated']);
    expect(r.protectedCount).toBe(5);
  });

  it('protects ancestors and descendants of every llama-server (even when not in rootPids)', () => {
    const procs: ProcInfo[] = [
      mk(10, 'wt.exe', 'C:\\x\\wt.exe', { ppid: 9999 }), // terminal that started it
      mk(11, 'cmd.exe', 'C:\\x\\cmd.exe', { ppid: 10 }),
      mk(12, 'llama-server.exe', 'E:\\m\\llama-server.exe', { ppid: 11 }),
      mk(13, 'cudahelper.exe', 'E:\\m\\cudahelper.exe', { ppid: 12 }), // child
      mk(14, 'other.exe', 'E:\\m\\other.exe', { ppid: 9999 }),
    ];
    const r = classifyProcesses(procs, { ...CTX, rootPids: [] });
    expect(names(r.candidates)).toEqual(['other']);
  });

  it('tree walk is cycle-safe (ppid loops, self-parent)', () => {
    const procs: ProcInfo[] = [
      mk(100, 'a.exe', 'C:\\x\\a.exe', { ppid: 101 }),
      mk(101, 'b.exe', 'C:\\x\\b.exe', { ppid: 100 }),
      mk(102, 'c.exe', 'C:\\x\\c.exe', { ppid: 102 }),
    ];
    const r = classifyProcesses(procs, { ...CTX, rootPids: [100] });
    expect(names(r.candidates)).toEqual(['c']);
  });

  it('protects WebView2 runtimes hosted by a Windows component (Search, Widgets), also through WebView2 chains', () => {
    const SEARCH = 'C:\\Windows\\SystemApps\\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\\SearchHost.exe';
    const WV = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\158.0\\msedgewebview2.exe';
    const procs: ProcInfo[] = [
      mk(10, 'SearchHost.exe', SEARCH),
      mk(11, 'msedgewebview2.exe', WV, { ppid: 10 }),
      mk(12, 'msedgewebview2.exe', WV, { ppid: 11 }), // renderer of the shell webview
      mk(20, 'Teams.exe', 'C:\\Users\\u\\AppData\\Local\\Teams\\Teams.exe'),
      mk(21, 'msedgewebview2.exe', WV, { ppid: 20 }), // webview of a user app: an ordinary candidate
      mk(30, 'msedgewebview2.exe', WV, { ppid: 9999 }), // orphan: candidate
    ];
    const r = classifyProcesses(procs, { ...CTX, rootPids: [] });
    expect(r.candidates.find((g) => g.name === 'msedgewebview2')?.pids).toEqual([21, 30]);
    expect(names(r.candidates).sort()).toEqual(['Teams', 'msedgewebview2']);
    expect(r.protectedCount).toBe(3);
  });

  it('full fixture: only the 3 user apps survive; the zoo is counted as protected', () => {
    const r = classifyProcesses(baseProcs(), CTX);
    expect(names(r.candidates)).toEqual(['Discord', 'steam', 'claude']);
    expect(r.protectedCount).toBe(baseProcs().length - 4);
  });
});

// ------------------------------------------------------------------ classifyProcesses: grouping
describe('classifyProcesses: grouping', () => {
  it('groups by name+path, sums RAM, orders by RAM desc, assigns g1..gN keys, first title wins (max 80)', () => {
    const procs: ProcInfo[] = [
      mk(1001, 'a.exe', 'C:\\x\\a.exe', { mb: 100 }),
      mk(1002, 'B.exe', 'C:\\x\\b.exe', { mb: 50, title: '' }),
      mk(1003, 'b.exe', 'c:\\X\\B.EXE', { mb: 250, title: 'T'.repeat(200) }), // same group as 1002 (case-insensitive)
      mk(1004, 'b.exe', 'C:\\other\\b.exe', { mb: 120 }), // same name, other path = other group
      mk(1005, 'c.exe', 'C:\\x\\c.exe', { mb: 1 }),
    ];
    const { candidates } = classifyProcesses(procs, CTX);
    expect(candidates.map((g) => [g.key, g.name, g.processCount, g.ramBytes / MB])).toEqual([
      ['g1', 'B', 2, 300],
      ['g2', 'b', 1, 120],
      ['g3', 'a', 1, 100],
      ['g4', 'c', 1, 1],
    ]);
    expect(candidates[0].pids).toEqual([1002, 1003]);
    expect(candidates[0].windowTitle).toBe('T'.repeat(80));
    expect(candidates[2].windowTitle).toBeUndefined();
  });
});

// ------------------------------------------------------------------ parseProcessList
describe('parseProcessList', () => {
  it('accepts the {sessionId, procs[]} wrapper', () => {
    const r = parseProcessList(JSON.stringify({ sessionId: 2, procs: [{ pid: 5, ppid: 1, name: 'a.exe', path: 'C:\\a.exe', ws: 1000, session: 2, title: 'T' }] }));
    expect(r.sessionId).toBe(2);
    expect(r.procs).toEqual([{ pid: 5, ppid: 1, name: 'a.exe', path: 'C:\\a.exe', ws: 1000, session: 2, title: 'T' }]);
  });

  it('accepts a single object (PowerShell unwraps 1-item lists) and a single-object procs field', () => {
    const one = { pid: 5, ppid: 1, name: 'a.exe', path: 'C:\\a.exe', ws: 1, session: 1, title: null };
    expect(parseProcessList(JSON.stringify(one)).procs).toHaveLength(1);
    const w = parseProcessList(JSON.stringify({ sessionId: 1, procs: one }));
    expect(w.procs).toHaveLength(1);
    expect(w.sessionId).toBe(1);
  });

  it('accepts a bare array', () => {
    const r = parseProcessList(JSON.stringify([{ pid: 1, name: 'a' }, { pid: 2, name: 'b' }]));
    expect(r.procs.map((p) => p.pid)).toEqual([1, 2]);
    expect(r.sessionId).toBeNull();
  });

  it('handles null / missing fields and drops garbage entries; strips a BOM; tolerates empty input', () => {
    const r = parseProcessList('\uFEFF' + JSON.stringify({ sessionId: null, procs: [{ pid: 7, ppid: null, name: null, path: null, ws: null, session: null, title: null }, null, 'x', { name: 'nopid' }] }));
    expect(r.sessionId).toBeNull();
    expect(r.procs).toEqual([{ pid: 7, ppid: 0, name: '', path: null, ws: 0, session: null, title: null }]);
    expect(parseProcessList('  ').procs).toEqual([]);
    expect(parseProcessList(JSON.stringify({ sessionId: 1, procs: null })).procs).toEqual([]);
  });

  it('numeric strings are accepted, junk rejected', () => {
    const r = parseProcessList(JSON.stringify([{ pid: '12', ppid: '3', name: 'a', ws: '2048', session: '1' }]));
    expect(r.procs[0]).toMatchObject({ pid: 12, ppid: 3, ws: 2048, session: 1 });
  });
});

// ------------------------------------------------------------------ parseAiVerdicts
describe('parseAiVerdicts', () => {
  const keys = ['g1', 'g2', 'g3'];

  it('parses clean JSON', () => {
    const r = parseAiVerdicts('{"chiudi":["g1","g2"],"tieni":{"g3":"lavoro"}}', keys);
    expect([...(r?.close ?? [])]).toEqual(['g1', 'g2']);
    expect([...(r?.keep ?? [])]).toEqual([['g3', 'lavoro']]);
  });

  it('parses JSON wrapped in prose / code fence', () => {
    const r = parseAiVerdicts('Certo!\n```json\n{"chiudi":["g2"],"tieni":{}}\n```\nSpero vada bene {ok}', keys);
    expect([...(r?.close ?? [])]).toEqual(['g2']);
  });

  it('returns null on garbage / missing keys / wrong shapes', () => {
    expect(parseAiVerdicts('non so', keys)).toBeNull();
    expect(parseAiVerdicts('{ rotto', keys)).toBeNull();
    expect(parseAiVerdicts('{"foo":1}', keys)).toBeNull();
    expect(parseAiVerdicts('[1,2]', keys)).toBeNull();
    expect(parseAiVerdicts('{"chiudi":"g1"}', keys)).toBeNull();
  });

  it('ignores unknown ids and non-string entries', () => {
    const r = parseAiVerdicts('{"chiudi":["g1","g99","svchost",5,null],"tieni":{"g77":"x","g3":"ok"}}', keys);
    expect([...(r?.close ?? [])]).toEqual(['g1']);
    expect([...(r?.keep.keys() ?? [])]).toEqual(['g3']);
  });

  it('caps reasons at 80 chars; keep wins over close for the same id', () => {
    const r = parseAiVerdicts(JSON.stringify({ chiudi: ['g1', 'g2'], tieni: { g1: 'x'.repeat(300) } }), keys);
    expect(r?.keep.get('g1')).toHaveLength(80);
    expect(r?.close.has('g1')).toBe(false);
    expect(r?.close.has('g2')).toBe(true);
  });
});

describe('rulesVerdict', () => {
  it('keeps work/dev/agent/terminal/password tools with an Italian reason, closes everything else', () => {
    for (const n of ['claude', 'ChatGPT', 'codex', 'antigravity', 'Code', 'cursor', 'windsurf', 'devenv', 'idea64', 'pycharm64', 'webstorm64', 'rider64', 'notepad', 'notepad++', 'sublime_text', 'obsidian', 'WINWORD', 'excel', 'powerpnt', 'onenote', 'outlook', 'acrobat', 'WindowsTerminal', 'wt', 'powershell', 'pwsh', 'cmd', 'bash', 'mintty', 'blender', 'unity', 'unrealeditor', 'robloxstudiobeta', 'keepass', '1password', 'bitwarden']) {
      const v = rulesVerdict({ name: n });
      expect(v.verdict, n).toBe('keep');
      expect(v.reason, n).toBeTruthy();
    }
    for (const n of ['Discord', 'steam', 'EpicGamesLauncher', 'msedge', 'FreeDownloadManager', 'NVIDIA Overlay']) {
      expect(rulesVerdict({ name: n })).toEqual({ verdict: 'close' });
    }
  });

  it('keeps language runtimes (they may be servers or agents)', () => {
    for (const n of ['node', 'python', 'pythonw', 'java', 'javaw', 'dotnet', 'deno', 'bun']) {
      expect(rulesVerdict({ name: n }).verdict, n).toBe('keep');
    }
  });
});

describe('propagateKeep: helpers of kept apps stay with them', () => {
  const CLAUDE = 'C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\claude.exe';
  function verdicts(procs: ProcInfo[]) {
    const { candidates } = classifyProcesses(procs, { ...CTX, rootPids: [] });
    const groups = candidates.map((c) => ({ key: c.key, name: c.name, exePath: c.exePath, processCount: c.processCount, ramBytes: c.ramBytes, ...rulesVerdict(c) }));
    return propagateKeep(groups, candidates, procs);
  }

  it('keeps MCP servers and shell pipelines spawned by a kept app, also through a protected cmd.exe', () => {
    const groups = verdicts([
      mk(10, 'claude.exe', CLAUDE),
      mk(11, 'cmd.exe', 'C:\\Windows\\System32\\cmd.exe', { ppid: 10 }), // protected, crossed by the walk
      mk(12, 'StudioMCP.exe', 'C:\\Users\\u\\AppData\\Local\\Roblox\\StudioMCP.exe', { ppid: 11 }),
      mk(13, 'bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', { ppid: 10 }),
      mk(14, 'head.exe', 'C:\\Program Files\\Git\\usr\\bin\\head.exe', { ppid: 13 }),
      mk(20, 'steam.exe', STEAM_PATH),
      mk(21, 'steamwebhelper.exe', 'C:\\Program Files (x86)\\Steam\\bin\\cef\\steamwebhelper.exe', { ppid: 20 }),
    ]);
    const by = (n: string) => groups.find((g) => g.name === n);
    expect(by('StudioMCP')).toMatchObject({ verdict: 'keep', reason: 'processo di claude (tenuta)' });
    expect(by('head')).toMatchObject({ verdict: 'keep', reason: 'processo di bash (tenuta)' });
    expect(by('steam')?.verdict).toBe('close');
    expect(by('steamwebhelper')?.verdict).toBe('close');
  });

  it('is cycle-safe and never turns unrelated groups into keep', () => {
    const groups = verdicts([mk(1, 'a.exe', 'C:\\x\\a.exe', { ppid: 2 }), mk(2, 'b.exe', 'C:\\x\\b.exe', { ppid: 1 }), mk(5, 'claude.exe', CLAUDE)]);
    expect(groups.map((g) => [g.name, g.verdict])).toEqual(
      expect.arrayContaining([
        ['a', 'close'],
        ['b', 'close'],
        ['claude', 'keep'],
      ]),
    );
  });
});

// ------------------------------------------------------------------ service harness
interface Rig {
  svc: BeastModeService;
  killed: number[];
  state: { procs: ProcInfo[]; online: boolean; busy: boolean; free: number; killImpl?: (pid: number) => void };
  sleeps: number[];
  deps: BeastDeps;
}

function makeRig(over: Partial<BeastDeps> = {}, baseUrl = 'http://127.0.0.1:1'): Rig {
  const killed: number[] = [];
  const sleeps: number[] = [];
  const state: Rig['state'] = { procs: baseProcs(), online: false, busy: false, free: 2 * 1024 * MB };
  const deps: BeastDeps = {
    listProcesses: async (): Promise<ProcessSnapshot> => ({ sessionId: 1, procs: state.procs.map((p) => ({ ...p })) }),
    kill: (pid) => {
      if (state.killImpl) state.killImpl(pid);
      killed.push(pid);
    },
    llm: { getBaseUrl: () => baseUrl, getModel: () => 'test-model', isOnline: () => state.online, isAgentBusy: () => state.busy },
    rootPids: () => CTX.rootPids,
    qwenRoot: () => CTX.qwenRoot,
    appDir: CTX.appDir,
    systemRoot: CTX.systemRoot,
    freeMem: () => state.free,
    totalMem: () => 14 * 1024 * MB,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
  };
  return { svc: new BeastModeService(deps), killed, state, sleeps, deps };
}

const mocks: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (mocks.length) await mocks.pop()?.close();
});

async function scriptedMock(text: string): Promise<ScriptedMock> {
  const m = await startScriptedMock(() => ({ text }));
  mocks.push(m);
  return m;
}

/** HTTP server that accepts connections and never answers (slow model). */
async function hangingServer(): Promise<{ url: string; hits: () => number; close(): Promise<void> }> {
  let hits = 0;
  const server = http.createServer((_req, _res) => {
    hits++;
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const m = {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  mocks.push(m);
  return m;
}

// ------------------------------------------------------------------ scan: AI path
describe('BeastModeService.scan (AI via scripted mock on port 0)', () => {
  it('asks the AI with thinking off, max_tokens <= 600 and ONLY candidate lines; applies the verdicts', async () => {
    const mock = await scriptedMock('Ecco:\n```json\n{"chiudi":["g1","g2","g99"],"tieni":{"g3":"sto lavorando"}}\n```');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    const scan = await rig.svc.scan();

    expect(mock.requests).toHaveLength(1);
    const req = mock.requests[0];
    expect(req.chat_template_kwargs?.enable_thinking).toBe(false);
    expect(req.max_tokens).toBeGreaterThan(0);
    expect(req.max_tokens as number).toBeLessThanOrEqual(600);
    const user = req.messages.find((m) => m.role === 'user')?.content ?? '';
    const system = req.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(user).toContain('g1 | Discord');
    expect(user).toContain('g2 | steam');
    expect(user).toContain('g3 | claude');
    expect(user).toContain('finestra: "Discord | #general"');
    expect(user).toContain('…\\Discord\\app-1\\Discord.exe');
    // protected processes are NEVER sent (the system prompt only names the app itself, generically)
    for (const forbidden of ['svchost', 'explorer', 'lsass', 'llama-server', 'cuckcode', 'powershell', 'System32']) {
      expect(user.toLowerCase(), forbidden).not.toContain(forbidden.toLowerCase());
    }
    for (const forbidden of ['svchost', 'explorer', 'lsass', 'llama-server', 'powershell']) {
      expect(system.toLowerCase(), forbidden).not.toContain(forbidden);
    }

    expect(scan.source).toBe('ai');
    expect(scan.note).toBeUndefined();
    expect(scan.groups.map((g) => [g.key, g.verdict])).toEqual([
      ['g1', 'close'],
      ['g2', 'close'],
      ['g3', 'keep'],
    ]);
    expect(scan.groups[2].reason).toBe('sto lavorando');
    expect(scan.protectedCount).toBe(baseProcs().length - 4);
    expect(scan.totalRamBytes).toBe(14 * 1024 * MB);
    expect(scan.freeRamBytes).toBe(2 * 1024 * MB);
    // protected names never appear in the result either
    expect(JSON.stringify(scan).toLowerCase()).not.toMatch(/svchost|lsass|llama-server|cuckcode/);
  });

  it('groups the AI does not mention fall back to the rules verdict', async () => {
    const mock = await scriptedMock('{"chiudi":["g1"],"tieni":{}}');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    const scan = await rig.svc.scan();
    expect(scan.source).toBe('ai');
    expect(scan.groups.map((g) => [g.name, g.verdict])).toEqual([
      ['Discord', 'close'],
      ['steam', 'close'], // rules: close
      ['claude', 'keep'], // rules: keep
    ]);
    expect(scan.groups[2].reason).toBe('strumento di sviluppo/agente AI');
  });

  it('sends at most the top 40 groups; the rest get the rules verdict', async () => {
    const mock = await scriptedMock('{"chiudi":[],"tieni":{"g41":"nope","g1":"si"}}');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    rig.state.procs = Array.from({ length: 45 }, (_, i) => mk(1000 + i, `app${i}.exe`, `C:\\Users\\u\\app${i}\\app${i}.exe`, { mb: 500 - i }));
    const scan = await rig.svc.scan();
    const lines = (mock.requests[0].messages.find((m) => m.role === 'user')?.content ?? '').split('\n');
    expect(lines).toHaveLength(40);
    expect(lines[0].startsWith('g1 | app0')).toBe(true);
    expect(scan.groups).toHaveLength(45);
    expect(scan.groups[0]).toMatchObject({ key: 'g1', verdict: 'keep', reason: 'si' });
    expect(scan.groups[40]).toMatchObject({ key: 'g41', verdict: 'close' }); // g41 beyond top 40: id ignored, rules apply
  });

  it('concurrent scan() calls share one promise (one LLM request)', async () => {
    const mock = await scriptedMock('{"chiudi":["g1"],"tieni":{}}');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    const [a, b] = await Promise.all([rig.svc.scan(), rig.svc.scan()]);
    expect(a.scanId).toBe(b.scanId);
    expect(mock.requests).toHaveLength(1);
    const c = await rig.svc.scan();
    expect(c.scanId).not.toBe(a.scanId);
  });

  it('buildAiCandidateLines uses the last 3 path segments and sanitizes titles', () => {
    const { candidates } = classifyProcesses([mk(1, 'x.exe', 'C:\\a\\b\\c\\d\\x.exe', { title: 'he said "hi"\nnow' })], CTX);
    const line = buildAiCandidateLines(candidates);
    expect(line).toBe('g1 | x | …\\c\\d\\x.exe | 10 MB | finestra: "he said hi now"');
  });
});

// ------------------------------------------------------------------ scan: fallbacks
describe('BeastModeService.scan fallbacks', () => {
  it('agent busy -> rules, zero LLM requests', async () => {
    const mock = await scriptedMock('{"chiudi":["g1"],"tieni":{}}');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    rig.state.busy = true;
    const scan = await rig.svc.scan();
    expect(mock.requests).toHaveLength(0);
    expect(scan.source).toBe('rules');
    expect(scan.note).toBe('AI occupata nel turno: selezione con regole');
    expect(scan.groups.find((g) => g.name === 'claude')?.verdict).toBe('keep');
  });

  it('server offline -> rules, zero LLM requests', async () => {
    const mock = await scriptedMock('{}');
    const rig = makeRig({}, mock.url);
    rig.state.online = false;
    const scan = await rig.svc.scan();
    expect(mock.requests).toHaveLength(0);
    expect(scan.source).toBe('rules');
    expect(scan.note).toBe('Server offline: selezione con regole');
  });

  it('invalid AI answer -> rules with note', async () => {
    const mock = await scriptedMock('Non saprei proprio.');
    const rig = makeRig({}, mock.url);
    rig.state.online = true;
    const scan = await rig.svc.scan();
    expect(mock.requests).toHaveLength(1);
    expect(scan.source).toBe('rules');
    expect(scan.note).toBe('Risposta AI non valida: selezione con regole');
  });

  it('unreachable AI -> rules with note', async () => {
    const rig = makeRig({}, 'http://127.0.0.1:1');
    rig.state.online = true;
    const scan = await rig.svc.scan();
    expect(scan.source).toBe('rules');
    expect(scan.note).toMatch(/selezione con regole/);
  });

  it('AI timeout (tiny aiTimeoutMs + hanging server) -> rules', async () => {
    const slow = await hangingServer();
    const rig = makeRig({ aiTimeoutMs: 80 }, slow.url);
    rig.state.online = true;
    const t0 = Date.now();
    const scan = await rig.svc.scan();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(slow.hits()).toBe(1);
    expect(scan.source).toBe('rules');
    expect(scan.note).toBe('AI troppo lenta: selezione con regole');
  });

  it('cancel() aborts the in-flight AI request and rejects the scan', async () => {
    const slow = await hangingServer();
    const rig = makeRig({ aiTimeoutMs: 60_000 }, slow.url);
    rig.state.online = true;
    const p = rig.svc.scan();
    const settled = p.then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    await waitFor(() => slow.hits() === 1);
    rig.svc.cancel();
    expect(await settled).toMatch(/annullata/i);
    // a new scan works after a cancel
    rig.state.online = false;
    expect((await rig.svc.scan()).source).toBe('rules');
  });

  it('cancel() before the AI call (during process listing) also aborts', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const rig = makeRig({});
    const base = rig.deps.listProcesses;
    const svc = new BeastModeService({ ...rig.deps, listProcesses: async () => (await gate, base()) });
    const p = svc.scan();
    const settled = p.then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    svc.cancel();
    release();
    expect(await settled).toMatch(/annullata/i);
  });
});

// ------------------------------------------------------------------ kill
describe('BeastModeService.kill', () => {
  it('kills exactly the candidate pids of the selected keys', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    const discord = scan.groups.find((g) => g.name === 'Discord')?.key as string;
    const steam = scan.groups.find((g) => g.name === 'steam')?.key as string;
    const res = await rig.svc.kill(scan.scanId, [discord, steam]);
    expect(rig.killed.sort((a, b) => a - b)).toEqual([201, 202, 211]);
    expect(res.closedApps).toBe(2);
    expect(res.closedProcesses).toBe(3);
    expect(res.failed).toEqual([]);
    expect(res.freedEstimateBytes).toBe((300 + 300 + 500) * MB);
    expect(rig.sleeps).toEqual([1500]);
    expect(res.freeRamBytes).toBe(2 * 1024 * MB);
  });

  it('unknown keys are ignored; keys can only ever map to candidates (forged protected names / pids do nothing)', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    const res = await rig.svc.kill(scan.scanId, ['svchost', 'lsass', 'llama-server', 'cuckcode', '4', '100', '150', 'g99', 'g0', '__proto__', 'constructor']);
    expect(rig.killed).toEqual([]);
    expect(res.closedApps).toBe(0);
    expect(res.closedProcesses).toBe(0);
    expect(rig.sleeps).toEqual([]); // nothing killed -> no wait
    // mixed: only the real key acts
    const res2 = await rig.svc.kill(scan.scanId, ['svchost', 'g3', 'g99']);
    expect(rig.killed).toEqual([221]);
    expect(res2.closedApps).toBe(1);
  });

  it('every scan key maps to non-protected pids only (exhaustive over the fixture)', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    await rig.svc.kill(scan.scanId, scan.groups.map((g) => g.key));
    expect(rig.killed.sort((a, b) => a - b)).toEqual([201, 202, 211, 221]);
    const protectedPids = [4, 300, 301, 302, 100, 101, 150, 400];
    for (const pid of protectedPids) expect(rig.killed).not.toContain(pid);
  });

  it('PID reuse: a different name or path at the scanned pid is NOT killed', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    const steam = scan.groups.find((g) => g.name === 'steam')?.key as string;
    const claude = scan.groups.find((g) => g.name === 'claude')?.key as string;
    rig.state.procs = rig.state.procs.map((p) => {
      if (p.pid === 211) return { ...p, name: 'chrome.exe', path: 'C:\\Program Files\\Google\\chrome.exe' }; // other app, same pid
      if (p.pid === 221) return { ...p, path: 'C:\\Somewhere\\else\\claude.exe' }; // same name, other path
      return p;
    });
    const res = await rig.svc.kill(scan.scanId, [steam, claude]);
    expect(rig.killed).toEqual([]);
    expect(res.closedApps).toBe(0);
    expect(res.failed.map((f) => f.name).sort()).toEqual(['claude', 'steam']);
  });

  it('a pid that vanished from the fresh list is not killed', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    rig.state.procs = rig.state.procs.filter((p) => p.pid !== 202);
    await rig.svc.kill(scan.scanId, [scan.groups.find((g) => g.name === 'Discord')?.key as string]);
    expect(rig.killed).toEqual([201]);
  });

  it('a pid that became protected in the fresh list is NOT killed (other session / system path / llama-server child / critical name)', async () => {
    const cases: Array<(p: ProcInfo) => ProcInfo> = [
      (p) => ({ ...p, session: 0 }),
      (p) => ({ ...p, path: null }),
      (p) => ({ ...p, path: 'C:\\Windows\\System32\\' + p.name }),
      (p) => ({ ...p, ppid: 150 }), // now a child of llama-server
      (p) => ({ ...p, ppid: 100 }), // now a child of cuckCoDe
    ];
    for (const mutate of cases) {
      const rig = makeRig();
      const scan = await rig.svc.scan();
      rig.state.procs = rig.state.procs.map((p) => (p.pid === 221 ? mutate(p) : p));
      const res = await rig.svc.kill(scan.scanId, [scan.groups.find((g) => g.name === 'claude')?.key as string]);
      expect(rig.killed).toEqual([]);
      expect(res.closedApps).toBe(0);
    }
    // same PID now carries a critical name at the same path
    const rig = makeRig();
    const scan = await rig.svc.scan();
    rig.state.procs = rig.state.procs.map((p) => (p.pid === 221 ? { ...p, name: 'lsass.exe', path: CLAUDE_PATH } : p));
    await rig.svc.kill(scan.scanId, [scan.groups.find((g) => g.name === 'claude')?.key as string]);
    expect(rig.killed).toEqual([]);
  });

  it('a pid that became a root pid (cuckCoDe child) between scan and kill is NOT killed', async () => {
    const rootsNow = [100, 101];
    const rig = makeRig({ rootPids: () => rootsNow });
    const scan = await rig.svc.scan();
    rootsNow.push(211);
    const res = await rig.svc.kill(scan.scanId, [scan.groups.find((g) => g.name === 'steam')?.key as string]);
    expect(rig.killed).not.toContain(211);
    expect(res.closedApps).toBe(0);
  });

  it('ESRCH counts as already closed; EPERM and other errors are reported as failed', async () => {
    const rig = makeRig();
    const scan = await rig.svc.scan();
    rig.state.killImpl = (pid) => {
      if (pid === 211) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      if (pid === 221) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      if (pid === 201) throw new Error('boom');
    };
    const key = (n: string) => scan.groups.find((g) => g.name === n)?.key as string;
    const res = await rig.svc.kill(scan.scanId, [key('steam'), key('claude'), key('Discord')]);
    expect(res.closedApps).toBe(1); // steam (ESRCH)
    expect(res.closedProcesses).toBe(2); // steam 211 (ESRCH) + discord 202
    expect(res.failed).toEqual(expect.arrayContaining([
      { name: 'claude', reason: 'accesso negato' },
      { name: 'Discord', reason: 'boom' },
    ]));
    expect(res.failed).toHaveLength(2);
    expect(res.freedEstimateBytes).toBe((300 /* discord 202 */) * MB); // ESRCH pid is not counted as freed
  });

  it('EPERM/EACCES/"Access is denied" on elevated processes are reported per app and never abort the run', async () => {
    const cases: Array<() => Error> = [
      () => Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
      () => Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      () => new Error('Access is denied.'),
      () => new Error('Accesso negato.'),
    ];
    for (const makeErr of cases) {
      const rig = makeRig();
      const scan = await rig.svc.scan();
      // claude (221) is "elevated": it refuses; Discord 201 refuses but its sibling 202 and steam 211 succeed.
      rig.state.killImpl = (pid) => {
        if (pid === 221 || pid === 201) throw makeErr();
      };
      const key = (n: string) => scan.groups.find((g) => g.name === n)?.key as string;
      const res = await rig.svc.kill(scan.scanId, [key('Discord'), key('claude'), key('steam')]);
      expect(rig.killed).toEqual([202, 211]);
      expect(res.closedApps).toBe(1); // steam
      expect(res.closedProcesses).toBe(2); // discord 202 + steam 211
      expect(res.failed).toEqual(
        expect.arrayContaining([
          { name: 'claude', reason: 'accesso negato' },
          { name: 'Discord', reason: 'accesso negato' },
        ]),
      );
      expect(res.failed).toHaveLength(2);
      expect(res.freedEstimateBytes).toBe((300 + 500) * MB);
      expect(rig.sleeps).toEqual([1500]); // run completed through to the final settle
    }
  });

  it('unknown scanId rejects; expired scanId rejects', async () => {
    const rig = makeRig();
    await expect(rig.svc.kill('nope', ['g1'])).rejects.toThrow(/scadut|sconosciut/i);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const scan = await rig.svc.scan();
    vi.setSystemTime(new Date('2030-01-01T00:09:59Z'));
    await expect(rig.svc.kill(scan.scanId, ['g99'])).resolves.toBeDefined();
    vi.setSystemTime(new Date('2030-01-01T00:10:01Z'));
    await expect(rig.svc.kill(scan.scanId, ['g1'])).rejects.toThrow(/scadut|sconosciut/i);
    expect(rig.killed).toEqual([]);
  });

  it('scan ids are random and unique', async () => {
    const rig = makeRig();
    const a = await rig.svc.scan();
    const b = await rig.svc.scan();
    expect(a.scanId).not.toBe(b.scanId);
    expect(a.scanId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// ------------------------------------------------------------------ real enumeration (read-only, single test)
describe('BeastModeService.scan keeps helpers of kept apps', () => {
  it('a helper spawned by a kept app is proposed as keep, and the user can still close it explicitly', async () => {
    const rig = makeRig();
    rig.state.procs.push(mk(222, 'StudioMCP.exe', 'C:\\Users\\u\\AppData\\Local\\Roblox\\StudioMCP.exe', { ppid: 221 }));
    const scan = await rig.svc.scan();
    expect(scan.source).toBe('rules');
    const helper = scan.groups.find((g) => g.name === 'StudioMCP');
    expect(helper).toMatchObject({ verdict: 'keep', reason: 'processo di claude (tenuta)' });
    const res = await rig.svc.kill(scan.scanId, [helper!.key]);
    expect(rig.killed).toEqual([222]);
    expect(res.closedApps).toBe(1);
  });
});

describe('listProcessesWin (read-only real enumeration)', () => {
  it.skipIf(process.platform !== 'win32')('lists real processes and finds this very process', async () => {
    const snap = await listProcessesWin();
    expect(snap.sessionId).not.toBeNull();
    const me = snap.procs.find((p) => p.pid === process.pid);
    expect(me).toBeDefined();
    expect(me?.session).toBe(snap.sessionId);
    // classify with our own pid as root: we (and our ancestors/children) must be protected, never candidates
    const { candidates } = classifyProcesses(snap.procs, { sessionId: snap.sessionId, rootPids: [process.pid], qwenRoot: null, appDir: '', systemRoot: process.env.SystemRoot ?? 'C:\\Windows' });
    expect(candidates.flatMap((g) => g.pids)).not.toContain(process.pid);
    expect(candidates.flatMap((g) => g.pids)).not.toContain(4);
  }, 40_000);
});

// ------------------------------------------------------------------ IPC / contract
describe('CuckApi.beast contract', () => {
  it('mock-api implements beast (type-checked against CuckApi) with a realistic fixture', async () => {
    const beast: CuckApi['beast'] = createMockApi().beast;
    const scan = await beast.scan();
    expect(scan.source).toBe('ai');
    expect(scan.groups.filter((g) => g.verdict === 'close').map((g) => g.name)).toEqual(
      expect.arrayContaining(['Steam', 'Epic Games Launcher', 'Discord', 'Microsoft Edge', 'Free Download Manager', 'NVIDIA Overlay']),
    );
    expect(scan.groups.filter((g) => g.verdict === 'keep').map((g) => g.name)).toEqual(expect.arrayContaining(['Claude', 'ChatGPT', 'Antigravity']));
    for (const g of scan.groups.filter((x) => x.verdict === 'keep')) expect(g.reason).toBeTruthy();
    const res = await beast.kill(scan.scanId, ['g1', 'g3']);
    expect(res.closedApps).toBe(2);
    await expect(beast.cancel()).resolves.toBeUndefined();
  });
});
