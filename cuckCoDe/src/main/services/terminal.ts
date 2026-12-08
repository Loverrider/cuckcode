// Integrated terminal: PowerShell runs streamed to the renderer (no electron).
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { TerminalData, TerminalExit } from '../../shared/types';
import { checkCommand } from '../agent/security';
import { killTree, runPowerShell } from '../agent/shell';

export interface TerminalOptions {
  getRoot(): string | null;
  onData(e: TerminalData): void;
  onExit(e: TerminalExit): void;
  /** Called after a command finished (to refresh git/workspace state). */
  onFinished(): void;
}

export class TerminalService {
  private running = new Map<string, ChildProcess>();

  constructor(private readonly opts: TerminalOptions) {}

  run(command: string): { id: string } {
    const root = this.opts.getRoot();
    if (!root) throw new Error('Nessun workspace aperto.');
    if (typeof command !== 'string' || command.trim() === '') throw new Error('Comando vuoto.');
    const id = randomUUID();
    const started = Date.now();
    // Destructive-command filter: always enforced, also for commands typed by the user (ARCHITECTURE.md §2.5).
    const check = checkCommand(command, { root });
    if (!check.allowed) {
      // Emitted asynchronously so the renderer already holds the returned id when the events arrive.
      queueMicrotask(() => {
        this.opts.onData({ id, stream: 'system', data: `Comando bloccato: ${check.reason ?? 'non consentito.'}\n` });
        this.opts.onExit({ id, code: null, durationMs: Date.now() - started });
      });
      return { id };
    }
    void runPowerShell(command, {
      cwd: root,
      timeoutMs: 60 * 60 * 1000,
      onSpawn: (child) => this.running.set(id, child),
      onData: (stream, data) => this.opts.onData({ id, stream, data }),
    }).then((res) => {
      this.running.delete(id);
      if (res.exitCode === null && res.stderr) this.opts.onData({ id, stream: 'system', data: `${res.stderr}\n` });
      this.opts.onExit({ id, code: res.exitCode, durationMs: Date.now() - started });
      this.opts.onFinished();
    });
    return { id };
  }

  kill(id: string): void {
    const child = this.running.get(id);
    if (child) {
      this.opts.onData({ id, stream: 'system', data: 'Processo terminato dall’utente.\n' });
      killTree(child);
    }
  }

  killAll(): void {
    for (const child of this.running.values()) killTree(child);
    this.running.clear();
  }
}
