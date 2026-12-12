// Lifecycle of a CPU-only `llama-server --embeddings` child (light: 2 threads, below-normal priority).
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import type { EmbedModelProfile } from '../vault/embeddings';

export type EmbedServerState = 'off' | 'starting' | 'ready' | 'failed' | 'unavailable';

export interface EmbedServerStatus {
  state: EmbedServerState;
  reason?: string;
  baseUrl?: string;
}

export interface EmbedServerOptions {
  exePath: string;
  modelPath: string;
  profile: EmbedModelProfile;
  port?: number;
  threads?: number;
  ctx?: number;
  startTimeoutMs?: number;
  /** Extra args placed before the llama-server args (tests run `node script.js`). Production: none. */
  argsPrefix?: string[];
  /** Backoff before automatic restarts after a crash while ready. Default [5000, 30000]. */
  restartDelaysMs?: number[];
  pollMs?: number;
  spawnImpl?: (exe: string, args: string[], opts: SpawnOptions) => ChildProcess;
  healthImpl?: (baseUrl: string) => Promise<boolean>;
  onStatus?: (status: EmbedServerStatus) => void;
}

const STDERR_TAIL_BYTES = 4096;

async function defaultHealth(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    await res.text().catch(() => '');
    return res.status === 200;
  } catch {
    return false;
  }
}

export class EmbedServer {
  private readonly o: Required<Pick<EmbedServerOptions, 'port' | 'threads' | 'ctx' | 'startTimeoutMs' | 'pollMs'>> & EmbedServerOptions;
  private current: EmbedServerStatus = { state: 'off' };
  private child: ChildProcess | null = null;
  private stderrTail = '';
  private startPromise: Promise<EmbedServerStatus> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restarts = 0;
  private generation = 0;

  constructor(opts: EmbedServerOptions) {
    this.o = { port: 8091, threads: 2, ctx: 2048, startTimeoutMs: 60000, pollMs: 500, ...opts };
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.o.port}`;
  }

  /** Pid of the running child (diagnostics: RAM measurement), undefined when no child is alive. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  status(): EmbedServerStatus {
    return { ...this.current };
  }

  private set(state: EmbedServerState, reason?: string): void {
    this.current = { state, ...(reason ? { reason } : {}), ...(state === 'ready' ? { baseUrl: this.baseUrl } : {}) };
    this.o.onStatus?.(this.status());
  }

  /** Single-flight; resolves with the final status of this start attempt. */
  start(): Promise<EmbedServerStatus> {
    if (this.current.state === 'ready') return Promise.resolve(this.status());
    if (this.startPromise) return this.startPromise;
    this.restarts = 0;
    this.clearRestartTimer();
    const p = this.launch().finally(() => {
      if (this.startPromise === p) this.startPromise = null;
    });
    this.startPromise = p;
    return p;
  }

  private args(): string[] {
    const { modelPath, profile, threads, ctx, port, argsPrefix } = this.o;
    return [
      ...(argsPrefix ?? []),
      '-m', modelPath, '--embeddings', '--pooling', profile.pooling, '-ngl', '0',
      '-t', String(threads), '-c', String(ctx), '-b', String(ctx), '-ub', String(ctx),
      '--host', '127.0.0.1', '--port', String(port),
    ];
  }

  private async launch(): Promise<EmbedServerStatus> {
    if (!existsSync(this.o.exePath)) {
      this.set('unavailable', `llama-server not found: ${this.o.exePath}`);
      return this.status();
    }
    if (!existsSync(this.o.modelPath)) {
      this.set('unavailable', `embedding model not found: ${this.o.modelPath}`);
      return this.status();
    }
    const gen = ++this.generation;
    this.stderrTail = '';
    this.set('starting');
    let exited: { code: number | null } | null = null;
    let child: ChildProcess;
    try {
      const spawnFn = this.o.spawnImpl ?? ((exe, args, opts) => spawn(exe, args, opts));
      child = spawnFn(this.o.exePath, this.args(), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      this.set('failed', `spawn failed: ${e instanceof Error ? e.message : String(e)}`);
      return this.status();
    }
    this.child = child;
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });
    child.on('error', (err) => {
      if (gen === this.generation && !exited) exited = { code: null };
      this.stderrTail = (this.stderrTail + `\n${err.message}`).slice(-STDERR_TAIL_BYTES);
    });
    child.on('exit', (code) => {
      exited = { code };
      if (gen !== this.generation) return; // stopped or replaced
      this.child = null;
      if (this.current.state === 'ready') {
        this.set('failed', `embedding server exited with code ${code}${this.tailSuffix()}`);
        this.scheduleRestart();
      }
    });
    try {
      if (child.pid !== undefined) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* best effort */
    }

    const health = this.o.healthImpl ?? defaultHealth;
    const deadline = Date.now() + this.o.startTimeoutMs;
    while (gen === this.generation) {
      if (exited) {
        // give stderr a moment to flush
        await new Promise((r) => setTimeout(r, 30));
        this.child = null;
        this.set('failed', `embedding server exited with code ${(exited as { code: number | null }).code}${this.tailSuffix()}`);
        return this.status();
      }
      if (await health(this.baseUrl).catch(() => false)) {
        if (gen !== this.generation) break;
        this.set('ready');
        return this.status();
      }
      if (Date.now() >= deadline) {
        this.set('failed', `embedding server not ready after ${this.o.startTimeoutMs} ms${this.tailSuffix()}`);
        await this.killChild(child, gen);
        return this.status();
      }
      await new Promise((r) => setTimeout(r, this.o.pollMs));
    }
    return { state: 'off' }; // stopped meanwhile
  }

  private tailSuffix(): string {
    const t = this.stderrTail.trim();
    return t ? `\n${t}` : '';
  }

  private scheduleRestart(): void {
    const delays = this.o.restartDelaysMs ?? [5000, 30000];
    if (this.restarts >= Math.min(2, delays.length)) return;
    const delay = delays[this.restarts++];
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.startPromise) return;
      const p = this.launch().finally(() => {
        if (this.startPromise === p) this.startPromise = null;
      });
      this.startPromise = p;
    }, delay);
    this.restartTimer.unref?.();
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private async killChild(child: ChildProcess, gen: number): Promise<void> {
    if (gen === this.generation) this.child = null;
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    const gone = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(resolve, 3000).unref?.();
    });
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, (err) => {
          if (err) {
            try { child.kill(); } catch { /* already gone */ }
          }
          resolve();
        });
      });
    } else {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    await gone;
  }

  async stop(): Promise<void> {
    this.clearRestartTimer();
    this.generation++; // invalidates running start loop and exit handlers
    const child = this.child;
    this.child = null;
    if (child) await this.killChild(child, this.generation);
    if (this.current.state !== 'off' && this.current.state !== 'unavailable') this.set('off');
    this.startPromise = null;
  }

  dispose(): Promise<void> {
    return this.stop();
  }
}
