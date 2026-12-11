import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { canonicalReadCallKey, normalizeCommandTarget, semanticFailureSignature } from '../src/main/agent/agent-runner';
import { buildSystemPrompt, buildVerificationGatePrompt, VERIFICATION_GATE_MARKER } from '../src/main/agent/prompts';
import { powerShellArgs, runPowerShell } from '../src/main/agent/shell';
import { executeTool, getToolSchemas } from '../src/main/agent/tools';
import { GitService } from '../src/main/services/git-service';
import { DEFAULT_SETTINGS, SettingsStore } from '../src/main/services/settings-store';
import { createHarness, GIT_TEST_CONFIG, makeTempDir, removeDir, type Harness, type MockLlama } from './helpers/harness';

type ScriptedStep = {
  text?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
};

/** Lightweight in-test OpenAI SSE mock on ephemeral port 0 (never touches 127.0.0.1:8080). */
async function startScriptedMock(
  handler: (req: MockLlama['requests'][number], callIndex: number) => ScriptedStep,
): Promise<MockLlama> {
  const requests: MockLlama['requests'] = [];
  let idx = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockLlama['requests'][number];
      requests.push(body);
      const step = handler(body, idx++);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const id = `chatcmpl-scripted-${idx}`;
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
        id,
        object: 'chat.completion.chunk',
        model: 'qwen4-mock',
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      send(chunk({ role: 'assistant', content: '' }));
      if (step.text) send(chunk({ content: step.text }));
      if (step.toolCalls?.length) {
        step.toolCalls.forEach((tc, i) => {
          send(
            chunk({
              tool_calls: [
                {
                  index: i,
                  id: `call_scripted_${idx}_${i}`,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                },
              ],
            }),
          );
        });
      }
      send(chunk({}, step.toolCalls?.length ? 'tool_calls' : 'stop'));
      send({
        id,
        object: 'chat.completion.chunk',
        model: 'qwen4-mock',
        choices: [],
        usage: { prompt_tokens: 200, completion_tokens: 16, total_tokens: 216 },
        timings: { predicted_n: 16, predicted_per_second: 50, prompt_n: 200 },
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind scripted mock');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// The scripted scenarios run `cmd.exe /c <script>.bat` from the workspace cwd. Hosts that export
// NoDefaultCurrentDirectoryInExePath=1 make cmd.exe stop resolving cwd-relative scripts ("not recognized",
// ExitCode 1 instead of the expected idle timeout), so isolate the suite from that machine-level hardening flag.
const CWD_EXE_PATH_FLAG = 'NoDefaultCurrentDirectoryInExePath';
let savedCwdExePathFlag: string | undefined;
beforeAll(() => {
  savedCwdExePathFlag = process.env[CWD_EXE_PATH_FLAG];
  delete process.env[CWD_EXE_PATH_FLAG];
});
afterAll(() => {
  if (savedCwdExePathFlag === undefined) delete process.env[CWD_EXE_PATH_FLAG];
  else process.env[CWD_EXE_PATH_FLAG] = savedCwdExePathFlag;
});

const tempDirs: string[] = [];
const harnesses: Harness[] = [];
const mocks: MockLlama[] = [];

function tmpDir(prefix: string): string {
  const d = makeTempDir(prefix);
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (harnesses.length) harnesses.pop()?.cleanup();
  while (mocks.length) await mocks.pop()?.close();
  while (tempDirs.length) removeDir(tempDirs.pop()!);
});

// ---------------------------------------------------------------- 1. shell.ts idle watchdog & partial output
describe('shell.ts execution policy', () => {
  it('the child PowerShell always gets -ExecutionPolicy Bypass (process scope only, never Set-ExecutionPolicy)', () => {
    // Deterministic: the output of Get-ExecutionPolicy depends on the machine (a Group Policy scope wins over -ExecutionPolicy
    // and on the GitHub Windows runner it printed nothing), so the mechanism is checked on the arguments themselves.
    const args = powerShellArgs('npm test');
    const i = args.indexOf('-ExecutionPolicy');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('Bypass');
    expect(args.indexOf('-Command')).toBeGreaterThan(i);
    expect(args.join(' ')).not.toMatch(/Set-ExecutionPolicy/i);
  });

  it.runIf(process.platform === 'win32')('runs .ps1 scripts (npm.ps1) through the agent shell', async () => {
    const cwd = tmpDir('shell-policy');
    fs.writeFileSync(path.join(cwd, 'probe.ps1'), 'Write-Output "ps1-ok"\n', 'utf8');
    const res = await runPowerShell('& ./probe.ps1', { cwd, timeoutMs: 30_000 });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('ps1-ok');
  }, 35_000);
});

describe('shell.ts idle/no-output hang detection', () => {
  it('kills a silent hanging command quickly via idleTimeoutMs instead of waiting for wall-clock timeout', async () => {
    const cwd = tmpDir('shell-idle');
    const started = Date.now();
    const res = await runPowerShell('Start-Sleep -Seconds 30', {
      cwd,
      timeoutMs: 20_000,
      idleTimeoutMs: 700,
    });
    const elapsed = Date.now() - started;
    expect(res.timedOut).toBe(true);
    expect(res.idleTimedOut).toBe(true);
    expect(res.idleMs).toBeGreaterThanOrEqual(500);
    expect(res.bytesReceived).toBe(0);
    expect(elapsed).toBeLessThan(8_000);
  }, 15_000);

  it('captures and returns partial stdout and stderr emitted before hanging', async () => {
    const cwd = tmpDir('shell-partial');
    const cmd = [
      "[Console]::Out.WriteLine('PARTIAL_STDOUT_LINE')",
      '[Console]::Out.Flush()',
      "[Console]::Error.WriteLine('PARTIAL_STDERR_LINE')",
      '[Console]::Error.Flush()',
      'Start-Sleep -Seconds 30',
    ].join('; ');
    const res = await runPowerShell(cmd, {
      cwd,
      timeoutMs: 20_000,
      idleTimeoutMs: 800,
    });
    expect(res.timedOut).toBe(true);
    expect(res.idleTimedOut).toBe(true);
    expect(res.bytesReceived).toBeGreaterThan(0);
    expect(res.stdout).toContain('PARTIAL_STDOUT_LINE');
    expect(res.stderr).toContain('PARTIAL_STDERR_LINE');
  }, 15_000);

  it('resets the idle timer while output keeps streaming and finishes normally', async () => {
    const cwd = tmpDir('shell-active');
    const cmd = '1..4 | ForEach-Object { Write-Output "tick-$_"; Start-Sleep -Milliseconds 350 }';
    const res = await runPowerShell(cmd, {
      cwd,
      timeoutMs: 15_000,
      idleTimeoutMs: 1_500,
    });
    expect(res.timedOut).toBe(false);
    expect(res.idleTimedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('tick-1');
    expect(res.stdout).toContain('tick-4');
  }, 15_000);
});

// ---------------------------------------------------------------- 2. tools.ts timeout diagnosis & .bat CRLF Poka-Yoke
describe('tools.ts run_command diagnosis and .bat CRLF enforcement', () => {
  it('run_command returns partial output + [DIAGNOSI TIMEOUT / BLOCCO INTERATTIVO] and exitCode null on idle hang', async () => {
    const root = tmpDir('tool-timeout');
    const git = new GitService({ getRoot: () => root, setRoot: () => undefined }, { configArgs: GIT_TEST_CONFIG });
    const res = await executeTool(
      'run_command',
      {
        command: "[Console]::Out.WriteLine('BEFORE_PROMPT'); [Console]::Out.Flush(); Start-Sleep -Seconds 30",
        timeout_sec: 45,
      },
      {
        root,
        mode: 'code',
        settings: { ...DEFAULT_SETTINGS },
        signal: new AbortController().signal,
        git,
        setTodos: () => undefined,
        idleTimeoutMs: 800,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
    expect(res.timedOut).toBe(true);
    expect(res.idleTimedOut).toBe(true);
    expect(res.exitCode).toBeNull();
    expect(res.output).toContain('TIMEOUT per inattività');
    expect(res.output).toContain('BEFORE_PROMPT');
    expect(res.output).toContain('[DIAGNOSI TIMEOUT / BLOCCO INTERATTIVO]');
    expect(res.output).toMatch(/NON aumentare `timeout_sec`/i);
  }, 15_000);

  it('run_command schema explicitly advertises non-interactive discipline, idle cutoff, and max 300s cap', () => {
    const schemas = getToolSchemas(false);
    const runCmd = schemas.find((s) => s.function.name === 'run_command');
    expect(runCmd).toBeDefined();
    expect(runCmd!.function.description).toMatch(/non interattiv[oi]/i);
    expect(runCmd!.function.description).toMatch(/25s/);
    expect(runCmd!.function.description).toMatch(/300s/);
    expect(runCmd!.function.description).toMatch(/timeout_sec/);
  });

  it('write_file and edit_file enforce CRLF on .bat and .cmd files to prevent cmd.exe goto :LABEL breakage', async () => {
    const root = tmpDir('tool-crlf');
    const git = new GitService({ getRoot: () => root, setRoot: () => undefined }, { configArgs: GIT_TEST_CONFIG });
    const ctx = {
      root,
      mode: 'code' as const,
      settings: { ...DEFAULT_SETTINGS },
      signal: new AbortController().signal,
      git,
      setTodos: () => undefined,
    };

    const w = await executeTool('write_file', { path: 'service.bat', content: '@echo off\ngoto :START\n:START\necho ok\n' }, ctx);
    expect(w.ok).toBe(true);
    const rawAfterWrite = fs.readFileSync(path.join(root, 'service.bat'), 'utf8');
    expect(rawAfterWrite).toBe('@echo off\r\ngoto :START\r\n:START\r\necho ok\r\n');

    const e = await executeTool(
      'edit_file',
      { path: 'service.bat', old_string: 'echo ok', new_string: 'echo fixed\necho done' },
      ctx,
    );
    expect(e.ok).toBe(true);
    const rawAfterEdit = fs.readFileSync(path.join(root, 'service.bat'), 'utf8');
    expect(rawAfterEdit).toBe('@echo off\r\ngoto :START\r\n:START\r\necho fixed\r\necho done\r\n');
    // No bare LF remains in .bat
    expect(rawAfterEdit.replace(/\r\n/g, '')).not.toContain('\n');
  });
});

// ---------------------------------------------------------------- 3. Semantic normalization & signatures
describe('agent-runner semantic command normalization & failure signatures', () => {
  it('normalizes different timeout/wrapper/redirect invocations of the same script to one canonical target', () => {
    const variants = [
      'cmd.exe /c "echo 1 | C:\\Users\\demo\\projects\\app\\run-service.bat"',
      'cmd /c "echo 1 | \'C:\\Users\\demo\\projects\\app\\run-service.bat\'" 2>&1',
      '$out = cmd.exe /c "echo 1 | C:\\Users\\demo\\projects\\app\\run-service.bat" 2>&1 | Select-Object -Last 30',
      '$log = "$env:TEMP\\batout.txt"; cmd.exe /c "echo 1 | C:\\Users\\demo\\projects\\app\\run-service.bat > $log 2>&1"; Get-Content $log',
      '& "C:\\Users\\demo\\projects\\app\\run-service.bat" | Out-File out.log',
    ];
    const normalized = variants.map(normalizeCommandTarget);
    for (const n of normalized) {
      expect(n).toBe('c:/users/demo/projects/app/run-service.bat');
    }
  });

  it('keeps distinct npm.cmd/npx.cmd subcommands separate', () => {
    const t1 = normalizeCommandTarget('npm.cmd run test');
    const t2 = normalizeCommandTarget('npm.cmd run build');
    expect(t1).not.toBe(t2);
    expect(t1).toContain('test');
    expect(t2).toContain('build');
  });

  it('semanticFailureSignature ignores timeout_sec, duration wording, and wrappers', () => {
    const sig1 = semanticFailureSignature(
      'run_command',
      { command: 'cmd.exe /c "echo 1 | C:\\app\\run-service.bat"', timeout_sec: 45 },
      'ExitCode: n/d (TIMEOUT dopo 45s, byte ricevuti: 0)',
      true,
    );
    const sig2 = semanticFailureSignature(
      'run_command',
      {
        command: '$out = cmd.exe /c "echo 1 | C:\\app\\run-service.bat" 2>&1 | Select-Object -Last 30',
        timeout_sec: 240,
      },
      'ExitCode: n/d (TIMEOUT per inattività: nessun output per 25s, byte ricevuti: 0)',
      true,
    );
    expect(sig1).toBe('run_command:timeout:c:/app/run-service.bat');
    expect(sig2).toBe(sig1);

    const err1 = semanticFailureSignature(
      'run_command',
      { command: 'cmd /c C:\\app\\run-service.bat', timeout_sec: 30 },
      'ExitCode: 255\nSTDERR:\n> non atteso.',
      false,
    );
    const err2 = semanticFailureSignature(
      'run_command',
      { command: '$x = cmd.exe /c C:\\app\\run-service.bat 2>&1 | Select-Object -Last 10', timeout_sec: 60 },
      'ExitCode: 255\nSTDERR:\n> non atteso.',
      false,
    );
    expect(err1).toBe(err2);
    expect(err1).toContain('run_command:err:c:/app/run-service.bat:');
  });
});

// ---------------------------------------------------------------- 4. Non-blocking timeout steering, edit unlock & action-bias nudges
describe('agent-runner non-blocking timeout steering, probe-paralysis nudge & smart verification gate', () => {
  it('first timeout returns diagnosis without ANTI_SIMPLIFY, second attempt short-circuits in 0ms without killing the turn, and edit_file unlocks re-execution', async () => {
    const mock = await startScriptedMock((_req, callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: 'cmd.exe /c hang.bat', timeout_sec: 45 },
            },
          ],
        };
      }
      if (callIndex === 1) {
        // Model tries the bad pattern (bumping timeout_sec + wrapper) BEFORE editing any file -> 0 ms soft short-circuit, turn stays alive!
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: {
                command: '$out = cmd.exe /c "echo 1 | hang.bat" 2>&1 | Select-Object -Last 20',
                timeout_sec: 180,
              },
            },
          ],
        };
      }
      if (callIndex === 2) {
        // Model follows the steering nudge and edits hang.bat to fix the hang
        return {
          toolCalls: [
            {
              name: 'edit_file',
              args: {
                path: 'hang.bat',
                old_string: 'powershell -NoProfile -Command "Start-Sleep -Seconds 30"',
                new_string: 'echo FIXED_OK',
              },
            },
          ],
        };
      }
      if (callIndex === 3) {
        // After editing, hang.bat is unlocked and runs cleanly!
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: 'cmd.exe /c hang.bat', timeout_sec: 30 },
            },
          ],
        };
      }
      return { text: 'Ho corretto hang.bat e verificato FIXED_OK.' };
    });
    mocks.push(mock);

    const h = createHarness(mock, {}, { commandIdleTimeoutMs: 700 });
    harnesses.push(h);
    fs.writeFileSync(
      path.join(h.root, 'hang.bat'),
      '@echo off\r\npowershell -NoProfile -Command "Start-Sleep -Seconds 30"\r\n',
      'utf8',
    );

    await h.runner.submit('debugga hang.bat');

    // Full 5-step recovery completed without EVER aborting the turn!
    expect(mock.requests).toHaveLength(5);
    const firstToolMsg = String(mock.requests[1].messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    expect(firstToolMsg).toContain('[DIAGNOSI TIMEOUT / BLOCCO INTERATTIVO]');
    expect(firstToolMsg).not.toContain('NON SEMPLIFICARE');

    // 2nd run_command was short-circuited in 0ms with steering to edit_file, NOT a turn-killing system error
    const secondToolMsg = String(mock.requests[2].messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    expect(secondToolMsg).toContain('[COMANDO SALTATO (0 ms)');
    expect(secondToolMsg).toContain('edit_file');
    expect(h.tools()[1].durationMs).toBe(0);

    // After edit_file, hang.bat ran cleanly and produced FIXED_OK
    expect(h.tools()[3].status).toBe('done');
    expect(h.tools()[3].output).toContain('FIXED_OK');
    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.assistants().at(-1)?.text).toContain('FIXED_OK');
  }, 25_000);

  it('repeated failing run_command calls steer in-band without ever killing the turn or overnight /goal', async () => {
    const mock = await startScriptedMock((_req, callIndex) => {
      if (callIndex < 4) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: {
                command: `cmd.exe /c temp${callIndex + 1}.bat`,
              },
            },
          ],
        };
      }
      if (callIndex === 4) {
        return {
          toolCalls: [
            {
              name: 'write_file',
              args: { path: 'fixed.bat', content: '@echo off\r\necho OK_NOW\r\n' },
            },
          ],
        };
      }
      if (callIndex === 5) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: 'cmd.exe /c fixed.bat' },
            },
          ],
        };
      }
      return { text: 'Recuperato senza blocchi e verificato OK_NOW.' };
    });
    mocks.push(mock);

    const h = createHarness(mock);
    harnesses.push(h);
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(h.root, `temp${i}.bat`), '@echo off\r\necho > non atteso 1>&2\r\nexit /b 255\r\n', 'utf8');
    }
    await h.runner.submit('correggi gli script');

    // Never hard-aborted even after 4 repeated command errors; steered in-band on the 2nd error!
    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    const secondErrToolMsg = String(mock.requests[2].messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    expect(secondErrToolMsg).toContain('[CAMBIA STRATEGIA — STESSO ERRORE RIPETUTO');
    expect(h.assistants().at(-1)?.text).toContain('OK_NOW');
  }, 20_000);

  it('3+ exploratory run_command probes without any file edit inject [PASSA ALLE MODIFICHE REALI] without stopping the turn', async () => {
    const mock = await startScriptedMock((_req, callIndex) => {
      if (callIndex < 3) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: `Write-Output "probe-${callIndex + 1}"` },
            },
          ],
        };
      }
      if (callIndex === 3) {
        return {
          toolCalls: [
            {
              name: 'write_file',
              args: { path: 'app.js', content: 'console.log("REAL_FIX");\n' },
            },
          ],
        };
      }
      if (callIndex === 4) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: 'node app.js' },
            },
          ],
        };
      }
      return { text: 'Modifica reale applicata e verificata.' };
    });
    mocks.push(mock);

    const h = createHarness(mock);
    harnesses.push(h);
    await h.runner.submit('sistema app.js');

    // After the 3rd exploratory shell command with 0 edits, model receives action-bias steering inline
    const thirdToolMsg = String(mock.requests[3].messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    expect(thirdToolMsg).toContain('[PASSA ALLE MODIFICHE REALI]');
    // Turn was never aborted, and the real edit + verification succeeded
    expect(h.messages().some((m) => m.kind === 'system' && m.level === 'error')).toBe(false);
    expect(h.read('app.js')).toContain('REAL_FIX');
    expect(h.assistants().at(-1)?.text).toContain('Modifica reale applicata');
  }, 20_000);

  it('verification gate does NOT re-trigger after a timeout/interactive diagnosis on an edited code file', async () => {
    const mock = await startScriptedMock((_req, callIndex) => {
      if (callIndex === 0) {
        return {
          toolCalls: [
            {
              name: 'write_file',
              args: {
                path: 'interactive.bat',
                content: '@echo off\r\npowershell -NoProfile -Command "Start-Sleep -Seconds 30"\r\n',
              },
            },
          ],
        };
      }
      if (callIndex === 1) {
        return {
          toolCalls: [
            {
              name: 'run_command',
              args: { command: 'cmd.exe /c interactive.bat', timeout_sec: 30 },
            },
          ],
        };
      }
      // Model stops and reports the interactive blocker cleanly
      return { text: 'Lo script interactive.bat rimane bloccato in attesa interattiva; ecco la diagnosi.' };
    });
    mocks.push(mock);

    const h = createHarness(mock, {}, { commandIdleTimeoutMs: 700 });
    harnesses.push(h);
    await h.runner.submit('crea e testa interactive.bat');

    // Exactly 3 LLM requests: write_file -> run_command (timeout) -> final diagnosis (NO verification gate nudge!)
    expect(mock.requests).toHaveLength(3);
    const allUserTexts = mock.requests.flatMap((r) => r.messages.filter((m) => m.role === 'user').map((m) => String(m.content)));
    expect(allUserTexts.some((t) => t.includes(VERIFICATION_GATE_MARKER))).toBe(false);
    expect(h.assistants().at(-1)?.text).toContain('interactive.bat');
  }, 20_000);
});

// ---------------------------------------------------------------- 5. prompts.ts & settings-store.ts
describe('prompts.ts debugging/non-interactive rules and settings-store.ts timeout defaults', () => {
  it('DEFAULT_SETTINGS.commandTimeoutSec is 45, clamps to 5..300, and migrates legacy v1 120s -> 45s while preserving explicit v2 120s', () => {
    expect(DEFAULT_SETTINGS.commandTimeoutSec).toBe(45);

    const dir = tmpDir('settings-timeout');
    const clampFile = path.join(dir, 'clamp.json');
    const store = new SettingsStore(clampFile);
    expect(store.get().commandTimeoutSec).toBe(45);
    expect(store.update({ commandTimeoutSec: 1 }).commandTimeoutSec).toBe(5);
    expect(store.update({ commandTimeoutSec: 900 }).commandTimeoutSec).toBe(300);

    // Legacy file (no settingsVersion) with untouched default 120 migrates to 45
    const legacyDefaultFile = path.join(dir, 'legacy-120.json');
    fs.writeFileSync(legacyDefaultFile, JSON.stringify({ commandTimeoutSec: 120 }));
    expect(new SettingsStore(legacyDefaultFile).get().commandTimeoutSec).toBe(45);

    // Legacy file with custom value 90 stays 90
    const legacyCustomFile = path.join(dir, 'legacy-90.json');
    fs.writeFileSync(legacyCustomFile, JSON.stringify({ commandTimeoutSec: 90 }));
    expect(new SettingsStore(legacyCustomFile).get().commandTimeoutSec).toBe(90);

    // Explicit v2 user setting of 120 is persisted with settingsVersion: 2 and preserved on reload
    const explicitFile = path.join(dir, 'v2-120.json');
    const v2Store = new SettingsStore(explicitFile);
    v2Store.update({ commandTimeoutSec: 120 });
    const persisted = JSON.parse(fs.readFileSync(explicitFile, 'utf8')) as {
      commandTimeoutSec: number;
      settingsVersion: number;
    };
    expect(persisted.settingsVersion).toBe(2);
    expect(persisted.commandTimeoutSec).toBe(120);
    expect(new SettingsStore(explicitFile).get().commandTimeoutSec).toBe(120);
  });

  it('buildSystemPrompt includes Observe -> Hypothesize -> Inspect -> Fix -> Fast Verify and Windows non-interactive rules', () => {
    const prompt = buildSystemPrompt({ mode: 'code', workspace: 'C:\\ws' });
    expect(prompt).toContain('Observe → Hypothesize → Inspect → Fix → Fast Verify');
    expect(prompt).toContain('pause');
    expect(prompt).toContain('set /p');
    expect(prompt).toContain('Read-Host');
    expect(prompt).toContain('echo 1 | file.bat');
    expect(prompt).toContain('timeout_sec');
    expect(prompt).toContain('CRLF');
    expect(prompt).toContain('DIVIETO ASSOLUTO DI SEMPLIFICAZIONI');
    expect(prompt).toContain('TESTING OBBLIGATORIO END-TO-END');

    const planPrompt = buildSystemPrompt({ mode: 'plan', workspace: 'C:\\ws' });
    expect(planPrompt).toContain('SOLA LETTURA');
  });

  it('buildVerificationGatePrompt mandates fast non-interactive verification and forbids timeout bumping', () => {
    const gate = buildVerificationGatePrompt(['run-service.bat'], false);
    expect(gate).toContain(VERIFICATION_GATE_MARKER);
    expect(gate).toContain('run-service.bat');
    expect(gate).toMatch(/NON interattivo/i);
    expect(gate).toMatch(/15–30s/);
    expect(gate).toContain('echo X | file.bat');
    expect(gate).toMatch(/NON alzare `timeout_sec`/i);
  });
});

// ---------------------------------------------------------------- 6. duplicate read-only tool loop guard
describe('agent-runner duplicate read-only tool loop guard', () => {
  it('canonicalReadCallKey normalizes key order, whitespace and Windows path separators/case', () => {
    const a = canonicalReadCallKey('search_files', { path: 'C:\\Work\\Include', pattern: ' rdseed64_step ' });
    const b = canonicalReadCallKey('search_files', { pattern: 'rdseed64_step', path: 'c:/work/include', glob: '' });
    expect(a).toBe(b);
    const c = canonicalReadCallKey('search_files', { pattern: 'rdrand64_step', path: 'c:/work/include' });
    expect(a).not.toBe(c);
  });

  it('short-circuits a repeated search_files in 0ms, steers in-band, and allows re-reading after edit_file', async () => {
    const mock = await startScriptedMock((req, idx) => {
      if (idx === 0) return { toolCalls: [{ name: 'search_files', args: { pattern: 'MAGIC_VAL' } }] };
      if (idx === 1) return { toolCalls: [{ name: 'search_files', args: { pattern: 'MAGIC_VAL' } }] };
      if (idx === 2) {
        // The model must have received the 0ms loop-break steering message on the previous round.
        const lastTool = String(req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
        expect(lastTool).toContain('[LETTURA GIÀ ESEGUITA (0 ms) — LOOP INTERROTTO]');
        return { toolCalls: [{ name: 'edit_file', args: { path: 'sample.txt', old_string: 'MAGIC_VAL=1', new_string: 'MAGIC_VAL=2' } }] };
      }
      if (idx === 3) {
        // After editing a file, re-running the exact same search_files is allowed again.
        return { toolCalls: [{ name: 'search_files', args: { pattern: 'MAGIC_VAL' } }] };
      }
      return { text: 'Aggiornato MAGIC_VAL e verificato.' };
    });
    mocks.push(mock);

    const h = createHarness(mock);
    harnesses.push(h);
    fs.writeFileSync(path.join(h.root, 'sample.txt'), 'MAGIC_VAL=1\n');

    await h.runner.submit('cerca MAGIC_VAL e aggiornalo');
    const tools = h.tools();
    expect(tools).toHaveLength(4);
    expect(tools[0]).toMatchObject({ tool: 'search_files', status: 'done' });
    expect(tools[1]).toMatchObject({ tool: 'search_files', status: 'error', durationMs: 0 });
    expect(tools[2]).toMatchObject({ tool: 'edit_file', status: 'done' });
    expect(tools[3]).toMatchObject({ tool: 'search_files', status: 'done' });
    expect(tools[3].output).toContain('MAGIC_VAL=2');
    expect(h.assistants().at(-1)?.text).toContain('Aggiornato MAGIC_VAL');
  });

  it('hard-stops an infinite identical search_files loop instead of repeating hundreds of times', async () => {
    const mock = await startScriptedMock(() => ({
      toolCalls: [{ name: 'search_files', args: { pattern: 'MAGIC_VAL' } }],
    }));
    mocks.push(mock);

    const h = createHarness(mock);
    harnesses.push(h);
    fs.writeFileSync(path.join(h.root, 'sample.txt'), 'MAGIC_VAL=1\n');

    await h.runner.submit('cerca MAGIC_VAL');
    // 1 real call + 3 consecutive 0ms short-circuits -> clean turn stop
    expect(h.tools()).toHaveLength(4);
    expect(h.tools()[0].status).toBe('done');
    expect(h.tools().slice(1).every((t) => t.status === 'error' && t.durationMs === 0)).toBe(true);
    expect(h.messages().at(-1)).toMatchObject({
      kind: 'system',
      level: 'error',
      text: expect.stringContaining('stesse chiamate in lettura'),
    });
  });

  it('hard-stops an alternating A -> B -> A -> B -> A read-only loop even across read-only shell probes', async () => {
    const mock = await startScriptedMock((_req, idx) => {
      if (idx === 0) return { toolCalls: [{ name: 'search_files', args: { pattern: 'ALPHA' } }] };
      if (idx === 1) return { toolCalls: [{ name: 'search_files', args: { pattern: 'BETA' } }] };
      // Read-only shell probe between reads must NOT clear the read-call cache.
      if (idx === 2) return { toolCalls: [{ name: 'run_command', args: { command: 'Get-ChildItem' } }] };
      if (idx % 2 === 1) return { toolCalls: [{ name: 'search_files', args: { pattern: 'ALPHA' } }] };
      return { toolCalls: [{ name: 'search_files', args: { pattern: 'BETA' } }] };
    });
    mocks.push(mock);

    const h = createHarness(mock);
    harnesses.push(h);
    fs.writeFileSync(path.join(h.root, 'sample.txt'), 'ALPHA\nBETA\n');

    await h.runner.submit('esplora ALPHA e BETA');
    // 0: ALPHA (done), 1: BETA (done), 2: Get-ChildItem (done), 3: ALPHA (dup #1), 4: BETA (dup #2), 5: ALPHA (dup #3 -> stop)
    expect(h.tools()).toHaveLength(6);
    expect(h.tools().slice(0, 3).every((t) => t.status === 'done')).toBe(true);
    expect(h.tools().slice(3).every((t) => t.status === 'error' && t.durationMs === 0)).toBe(true);
    expect(h.messages().at(-1)).toMatchObject({
      kind: 'system',
      level: 'error',
      text: expect.stringContaining('stesse chiamate in lettura'),
    });
  });
});
