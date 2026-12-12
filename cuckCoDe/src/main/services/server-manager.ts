// llama-server lifecycle: health polling, start/stop/restart, log ring buffer (no electron).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import type { ModelQuant, ServerState, ServerStatus, Settings } from '../../shared/types';
import { isLoopbackUrl } from '../agent/security';
import { killTree } from '../agent/shell';

export interface ServerManagerOptions {
  getSettings(): Settings;
  /** Folder containing start-server.ps1 (null if not found). */
  getQwenRoot(): string | null;
  onStatus(status: ServerStatus): void;
  onLog(lines: string[]): void;
}

const POLL_MS = 2000;
const HEALTH_TIMEOUT_MS = 1500;
const LOG_LINES = 3000;
const LOG_BATCH_MS = 150;
const STARTING_WINDOW_MS = 10 * 60 * 1000;

/**
 * Explicit port of `serverUrl`, to forward as `-Port` — only to start-server.ps1 (the one script known to declare that
 * parameter). null = do not pass it: other script, unparsable URL, no explicit port (the script keeps its own default)
 * or a port outside 1-65535.
 */
export function startServerPort(script: string, serverUrl: string): number | null {
  if (script.toLowerCase() !== 'start-server.ps1') return null;
  let raw: string;
  try {
    raw = new URL(serverUrl).port;
  } catch {
    return null;
  }
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

/** Relative path (under qwenRoot) of the first shard of a quant's gguf. */
function quantModelPath(qwenRoot: string, quant: 'IQ2_S' | 'IQ3_XXS'): string {
  return path.join(qwenRoot, 'models', `GSQ-RCO-${quant}`, `Qwen4-35B-A3B-GSQ-RCO-${quant}-abliterated-00001-of-00002.gguf`);
}

/** 'auto' -> IQ3_XXS when its gguf is present, else IQ2_S; explicit values are returned as-is. */
export function resolveQuant(setting: ModelQuant, qwenRoot: string, exists: (p: string) => boolean): 'IQ2_S' | 'IQ3_XXS' {
  if (setting === 'IQ2_S' || setting === 'IQ3_XXS') return setting;
  return exists(quantModelPath(qwenRoot, 'IQ3_XXS')) ? 'IQ3_XXS' : 'IQ2_S';
}

/** Model installed by FirstSetup (`models/installed-model.json`), read only to decide what to forward. */
export interface InstalledModel {
  id: string;
  name: string;
  alias: string | null;
}

export const INSTALLED_MODEL_FILE = path.join('models', 'installed-model.json');

/** The setup manifest under qwenRoot, or null when it is absent, unreadable or not schema 1 (the legacy layout). */
export function readInstalledModel(qwenRoot: string, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): InstalledModel | null {
  try {
    const raw: unknown = JSON.parse(read(path.join(qwenRoot, INSTALLED_MODEL_FILE)).replace(/^﻿/, ''));
    if (!raw || typeof raw !== 'object') return null;
    const m = raw as Record<string, unknown>;
    if (m.schema !== 1 || typeof m.model !== 'string' || !m.model) return null;
    const id = typeof m.id === 'string' ? m.id : '';
    return { id, name: typeof m.name === 'string' && m.name ? m.name : id, alias: typeof m.alias === 'string' && m.alias ? m.alias : null };
  } catch {
    return null;
  }
}

/**
 * -Quant to forward to start-server.ps1. An explicit setting is always forwarded. 'auto' resolves a legacy quant only
 * when there is no setup manifest: with one, start-server.ps1 runs the model the setup installed, and forcing a legacy
 * quant would override the user's choice whenever an old GSQ-RCO file is still on disk.
 */
export function startQuant(
  setting: ModelQuant,
  qwenRoot: string,
  exists: (p: string) => boolean,
  installed: InstalledModel | null,
): 'IQ2_S' | 'IQ3_XXS' | null {
  if (setting === 'IQ2_S' || setting === 'IQ3_XXS') return setting;
  return installed ? null : resolveQuant('auto', qwenRoot, exists);
}

/** powershell arguments; -Port/-Quant/-CtxSize are forwarded only to start-server.ps1 (the script declaring them). */
export function buildStartArgs(
  scriptPath: string,
  opts: { port?: string | null; quant?: string | null; ctxSize?: number | null; isStartServerScript: boolean },
): string[] {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
  if (!opts.isStartServerScript) return args;
  if (opts.port) args.push('-Port', opts.port);
  if (opts.quant) args.push('-Quant', opts.quant);
  if (opts.ctxSize != null && Number.isFinite(opts.ctxSize) && opts.ctxSize > 0) args.push('-CtxSize', String(Math.floor(opts.ctxSize)));
  return args;
}

export class ServerManager {
  private status: ServerStatus;
  private child: ChildProcess | null = null;
  private startedAt = 0;
  private logs: string[] = [];
  private pendingLines: string[] = [];
  private logTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private stopping = false;
  private partial = { out: '', err: '' };
  private lastSignature = '';

  constructor(private readonly opts: ServerManagerOptions) {
    this.status = {
      state: 'offline',
      managed: false,
      pid: null,
      baseUrl: opts.getSettings().serverUrl,
      model: null,
      nCtx: null,
      lastError: null,
      since: Date.now(),
    };
  }

  // ------------------------------------------------------------ accessors
  getStatus(): ServerStatus {
    return { ...this.status, baseUrl: this.opts.getSettings().serverUrl };
  }

  getNCtx(): number | null {
    return this.status.nCtx;
  }

  getModel(): string | null {
    return this.status.model;
  }

  getLogs(): string[] {
    return [...this.logs];
  }

  clearLogs(): void {
    this.logs = [];
  }

  // ------------------------------------------------------------ polling
  startPolling(): void {
    if (this.pollTimer) return;
    void this.poll();
    this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
  }

  stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  dispose(): void {
    this.stopPolling();
    if (this.logTimer) clearTimeout(this.logTimer);
    this.logTimer = null;
  }

  private baseUrl(): string {
    const url = this.opts.getSettings().serverUrl;
    if (!isLoopbackUrl(url)) throw new Error('serverUrl non è un indirizzo loopback.');
    return url.replace(/\/+$/, '');
  }

  /** One health probe; updates the status. Exposed for tests / immediate refresh. */
  async poll(): Promise<ServerStatus> {
    if (this.polling) return this.getStatus();
    this.polling = true;
    try {
      const base = this.baseUrl();
      let next: ServerState;
      let error: string | null = this.status.lastError;
      try {
        const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
        next = res.status === 200 ? 'online' : res.status === 503 ? 'loading' : 'error';
        if (next === 'error') error = `Il server ha risposto HTTP ${res.status}.`;
      } catch {
        const alive = this.child !== null && this.child.exitCode === null;
        if (this.stopping) next = 'stopping';
        else if (alive && Date.now() - this.startedAt < STARTING_WINDOW_MS) next = 'starting';
        else if (this.status.state === 'error' && !alive) next = 'error';
        else next = 'offline';
      }
      if (next === 'online' && (this.status.state !== 'online' || this.status.nCtx === null)) {
        await this.readProps(base);
      }
      if (next !== 'online' && next !== 'loading') {
        this.status.model = this.status.model && next === 'starting' ? this.status.model : null;
        this.status.nCtx = null;
      }
      this.setStatus(next, next === 'error' ? error : next === 'online' ? null : this.status.lastError);
    } finally {
      this.polling = false;
    }
    return this.getStatus();
  }

  private async readProps(base: string): Promise<void> {
    try {
      const res = await fetch(`${base}/props`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS * 2) });
      if (!res.ok) return;
      const props = (await res.json()) as {
        default_generation_settings?: { n_ctx?: number };
        n_ctx?: number;
        model_alias?: string;
        model_path?: string;
      };
      this.status.nCtx = props.default_generation_settings?.n_ctx ?? props.n_ctx ?? null;
      this.status.model = props.model_alias ?? (props.model_path ? path.basename(props.model_path.replace(/\\/g, '/')) : null);
    } catch {
      /* props are best-effort */
    }
  }

  private setStatus(state: ServerState, lastError: string | null): void {
    const prev = this.status;
    this.status = {
      ...prev,
      state,
      lastError,
      managed: this.isManaged(),
      pid: this.isManaged() ? (this.child?.pid ?? null) : null,
      baseUrl: this.opts.getSettings().serverUrl,
      since: prev.state !== state ? Date.now() : prev.since,
    };
    const { since: _since, ...rest } = this.status;
    const signature = JSON.stringify(rest);
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.opts.onStatus(this.getStatus());
    }
  }

  private isManaged(): boolean {
    return this.child !== null && this.child.exitCode === null;
  }

  // ------------------------------------------------------------ logs
  private pushLog(line: string): void {
    this.logs.push(line);
    if (this.logs.length > LOG_LINES) this.logs.splice(0, this.logs.length - LOG_LINES);
    this.pendingLines.push(line);
    if (!this.logTimer) {
      this.logTimer = setTimeout(() => {
        this.logTimer = null;
        const batch = this.pendingLines;
        this.pendingLines = [];
        if (batch.length) this.opts.onLog(batch);
      }, LOG_BATCH_MS);
    }
  }

  private feed(kind: 'out' | 'err', chunk: string): void {
    const text = this.partial[kind] + chunk;
    const parts = text.split(/\r?\n/);
    this.partial[kind] = parts.pop() ?? '';
    for (const l of parts) if (l.length) this.pushLog(l);
  }

  // ------------------------------------------------------------ control
  async start(): Promise<ServerStatus> {
    const current = await this.poll();
    if (current.state === 'online' || current.state === 'loading') return current;
    if (this.isManaged()) return current;
    const root = this.opts.getQwenRoot();
    const script = this.opts.getSettings().startScript;
    if (!root) {
      this.setStatus('error', 'start-server.ps1 non trovato: imposta la cartella Qwen nelle impostazioni.');
      throw new Error('start-server.ps1 non trovato: imposta la cartella Qwen nelle impostazioni.');
    }
    const scriptPath = path.resolve(root, script);
    const rel = path.relative(root, scriptPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Lo script di avvio deve stare dentro la cartella Qwen.');

    this.stopping = false;
    this.logs = [];
    this.partial = { out: '', err: '' };
    const settings = this.opts.getSettings();
    const isStartServerScript = script.toLowerCase() === 'start-server.ps1';
    const port = startServerPort(script, settings.serverUrl);
    const args = buildStartArgs(scriptPath, {
      port: port !== null ? String(port) : null,
      quant: isStartServerScript ? startQuant(settings.modelQuant ?? 'auto', root, fs.existsSync, readInstalledModel(root)) : null,
      ctxSize: settings.serverCtxSize,
      isStartServerScript,
    });
    const child = spawn('powershell.exe', args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    this.startedAt = Date.now();
    child.stdout?.on('data', (b: Buffer) => this.feed('out', b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => this.feed('err', b.toString('utf8')));
    child.on('error', (err) => {
      this.pushLog(`[cuckCoDe] errore di avvio: ${err.message}`);
      this.child = null;
      this.setStatus('error', err.message);
    });
    child.on('exit', (code) => {
      if (this.partial.out) this.pushLog(this.partial.out);
      if (this.partial.err) this.pushLog(this.partial.err);
      this.partial = { out: '', err: '' };
      const wasStopping = this.stopping;
      this.child = null;
      this.stopping = false;
      if (!wasStopping && code !== 0 && code !== null) {
        const last = [...this.logs].reverse().find((l) => l.trim()) ?? `Il processo è terminato con codice ${code}.`;
        this.setStatus('error', last);
      } else {
        this.setStatus('offline', null);
      }
    });
    this.setStatus('starting', null);
    return this.getStatus();
  }

  private async findListeningPid(port: number): Promise<{ pid: number; name: string } | null> {
    if (process.platform !== 'win32') return null;
    const script =
      `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      `if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; if ($p) { "$($p.Id)|$($p.ProcessName)" } }`;
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
        if (err) return resolve(null);
        const m = /^(\d+)\|(.+)$/m.exec(String(stdout).trim());
        resolve(m ? { pid: Number(m[1]), name: m[2].trim() } : null);
      });
    });
  }

  async stop(): Promise<ServerStatus> {
    if (this.isManaged() && this.child) {
      this.stopping = true;
      this.setStatus('stopping', null);
      killTree(this.child);
      return this.getStatus();
    }
    const port = Number(new URL(this.baseUrl()).port || 80);
    const found = await this.findListeningPid(port);
    if (found && found.name.toLowerCase() === 'llama-server') {
      this.stopping = true;
      this.setStatus('stopping', null);
      killTree(found.pid);
    } else if (found) {
      throw new Error(`La porta ${port} è occupata da "${found.name}", non da llama-server: non lo termino.`);
    }
    return this.getStatus();
  }

  /**
   * True once the server is online. With `allowRestart`, starts it (or restarts a managed process stuck in error or
   * alive but silent past the starting window) and
   * polls until online or `timeoutMs`. Never throws for an offline server.
   */
  async ensureOnline(opts: { timeoutMs: number; allowRestart: boolean }): Promise<boolean> {
    let st = await this.poll();
    if (st.state === 'online') return true;
    if (!opts.allowRestart) return false;
    try {
      // 'offline' while our own process is still alive = past the starting window with /health silent: hung, restart it.
      const hung = st.state === 'offline' && this.isManaged();
      if ((st.state === 'error' || hung) && this.isManaged()) {
        this.pushLog(hung ? '[cuckCoDe] server avviato ma non risponde: riavvio automatico.' : '[cuckCoDe] server in errore: riavvio automatico.');
        await this.restart();
      } else if (st.state === 'offline' || st.state === 'error') {
        this.pushLog('[cuckCoDe] server offline: avvio automatico.');
        await this.start();
      }
    } catch (err) {
      this.pushLog(`[cuckCoDe] avvio automatico fallito: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      st = await this.poll();
      if (st.state === 'online') return true;
      if (st.state === 'error' && !this.isManaged()) return false;
      await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(0, deadline - Date.now()))));
    }
    return (await this.poll()).state === 'online';
  }

  async restart(): Promise<ServerStatus> {
    await this.stop();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await this.poll();
      if (st.state === 'offline' || st.state === 'error') break;
    }
    this.stopping = false;
    return this.start();
  }
}
