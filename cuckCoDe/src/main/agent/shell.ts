// PowerShell execution helper shared by the agent's run_command tool and the terminal service (no electron).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export const PS_PREFIX = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ";
const MAX_CAPTURE = 2 * 1024 * 1024;

export interface ShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** true when killed by the inactivity (no stdout/stderr) watchdog rather than the total wall-clock timeout. */
  idleTimedOut: boolean;
  /** Milliseconds elapsed since the last stdout/stderr chunk (or start) when killed by idle watchdog; 0 otherwise. */
  idleMs: number;
  /** Total raw bytes received on stdout + stderr. */
  bytesReceived: number;
  aborted: boolean;
  durationMs: number;
}

export interface ShellOptions {
  cwd: string;
  timeoutMs: number;
  /** Optional no-output watchdog in ms. When set (< timeoutMs), kills silent/interactive hangs quickly. */
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  onData?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  onSpawn?: (child: ChildProcess) => void;
}

/** Kills a process and all its children. */
export function killTree(child: ChildProcess | number): void {
  const pid = typeof child === 'number' ? child : child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * `-ExecutionPolicy Bypass` applies to this child process only (never written to the system): on Windows clients the
 * default policy is Restricted, so `npm test` resolves to npm.ps1 and fails with PSSecurityException — measured in
 * the Qwen4 benchmark, where every first `npm test` of the agent failed and cost a recovery step. The agent can
 * already run any command (behind approvals), so this widens nothing.
 */
export function powerShellArgs(command: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${PS_PREFIX}${command}`];
}

export function runPowerShell(command: string, opts: ShellOptions): Promise<ShellResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let idleTimedOut = false;
    let idleMs = 0;
    let bytesReceived = 0;
    let lastDataAt = started;
    let aborted = false;
    let settled = false;

    const exe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const child = spawn(exe, powerShellArgs(command), {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    opts.onSpawn?.(child);

    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let killFallback: ReturnType<typeof setTimeout> | null = null;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const clearWatchdogs = () => {
      clearTimeout(timer);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const finish = (code: number | null, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearWatchdogs();
      if (killFallback) clearTimeout(killFallback);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      const tailOut = outDec.end();
      if (tailOut && stdout.length < MAX_CAPTURE) stdout += tailOut;
      const tailErr = errDec.end();
      if (tailErr && stderr.length < MAX_CAPTURE) stderr += tailErr;
      resolve({
        exitCode: code,
        stdout,
        stderr: extraErr ? `${stderr}${stderr ? '\n' : ''}${extraErr}` : stderr,
        timedOut,
        idleTimedOut,
        idleMs,
        bytesReceived,
        aborted,
        durationMs: Date.now() - started,
      });
    };

    const forceTerminate = () => {
      clearWatchdogs();
      killTree(child);
      if (!killFallback) {
        // Grandchildren (e.g. elevated / detached processes) can keep stdio pipes open after exit, preventing 'close'.
        killFallback = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, 1500);
      }
    };

    const effectiveTimeoutMs = Math.max(1000, opts.timeoutMs);
    const effectiveIdleMs =
      opts.idleTimeoutMs && opts.idleTimeoutMs > 0 && opts.idleTimeoutMs < effectiveTimeoutMs
        ? Math.max(200, opts.idleTimeoutMs)
        : 0;

    const timer = setTimeout(() => {
      timedOut = true;
      forceTerminate();
    }, effectiveTimeoutMs);

    const armIdleTimer = () => {
      if (!effectiveIdleMs || settled || timedOut || aborted) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || timedOut || aborted) return;
        timedOut = true;
        idleTimedOut = true;
        idleMs = Date.now() - lastDataAt;
        forceTerminate();
      }, effectiveIdleMs);
    };
    armIdleTimer();

    const onAbort = () => {
      aborted = true;
      forceTerminate();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (buf: Buffer) => {
      lastDataAt = Date.now();
      bytesReceived += buf.length;
      armIdleTimer();
      const s = outDec.write(buf);
      if (stdout.length < MAX_CAPTURE) stdout += s;
      opts.onData?.('stdout', s);
    });
    child.stderr?.on('data', (buf: Buffer) => {
      lastDataAt = Date.now();
      bytesReceived += buf.length;
      armIdleTimer();
      const s = errDec.write(buf);
      if (stderr.length < MAX_CAPTURE) stderr += s;
      opts.onData?.('stderr', s);
    });
    child.on('error', (err) => finish(null, err.message));
    child.on('exit', (code) => {
      if (aborted || timedOut) {
        // Brief grace window so buffered stdout/stderr chunks flush before tearing down pipes.
        if (!exitDrainTimer) {
          exitDrainTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(code);
          }, 150);
        }
      }
    });
    child.on('close', (code) => finish(code));
  });
}
