// Active workspace root + guarded file-system operations (no electron).
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FileContent, FsEntry, WorkspaceInfo } from '../../shared/types';
import { resolveInside } from '../agent/security';
import type { GitService } from './git-service';
import type { SettingsStore } from './settings-store';

export interface WorkspaceOptions {
  git: GitService;
  settings: SettingsStore;
  /** Fired with the refreshed info whenever the root or the repo state changes. */
  onChanged(info: WorkspaceInfo | null): void;
}

const MAX_READ_BYTES = 2 * 1024 * 1024;
/** Entries omitted entirely from listDir (never shown in the file tree). */
const LIST_HIDDEN = new Set(['.git', 'node_modules']);

export class WorkspaceService {
  private root: string | null = null;
  private info: WorkspaceInfo | null = null;
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: WorkspaceOptions) {}

  getRoot(): string | null {
    return this.root;
  }

  getInfo(): WorkspaceInfo | null {
    return this.info ? { ...this.info } : null;
  }

  private requireRoot(): string {
    if (!this.root) throw new Error('Nessun workspace aperto.');
    return this.root;
  }

  /** Opens a folder as the active workspace (updates recents + lastWorkspace). */
  async open(dir: string): Promise<WorkspaceInfo> {
    if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\0')) throw new Error('Percorso della cartella non valido.');
    const abs = path.resolve(dir);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat?.isDirectory()) throw new Error(`La cartella non esiste: ${abs}`);
    const top = await this.opts.git.toplevel(abs);
    const root = top ?? abs;
    const info = await this.setRootInternal(root);
    const s = this.opts.settings.get();
    const recents = [root, ...s.recentWorkspaces.filter((r) => path.relative(r, root) !== '')].slice(0, 8);
    this.opts.settings.update({ recentWorkspaces: recents, lastWorkspace: root });
    return info;
  }

  /** Switches the active root (worktree switch) without touching recents. */
  async setActiveRoot(dir: string): Promise<WorkspaceInfo> {
    const abs = path.resolve(dir);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat?.isDirectory()) throw new Error(`La cartella non esiste: ${abs}`);
    return this.setRootInternal(abs);
  }

  private async setRootInternal(root: string): Promise<WorkspaceInfo> {
    this.root = root;
    const info = await this.opts.git.info(root);
    this.info = info;
    this.opts.onChanged({ ...info });
    return { ...info };
  }

  /** Re-detects branch/head and pushes workspace:changed (debounced). */
  notifyChanged(): void {
    if (!this.root) return;
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      void this.refresh();
    }, 120);
  }

  async refresh(): Promise<WorkspaceInfo | null> {
    if (!this.root) return null;
    const root = this.root;
    const info = await this.opts.git.info(root);
    if (this.root !== root) return this.getInfo();
    this.info = info;
    this.opts.onChanged({ ...info });
    return { ...info };
  }

  /** Reopens CUCK_OPEN_WORKSPACE (E2E) or lastWorkspace if it still exists. */
  async restore(envOverride?: string | null): Promise<void> {
    const candidates = [envOverride, this.opts.settings.get().lastWorkspace].filter((c): c is string => !!c);
    for (const c of candidates) {
      try {
        await this.open(c);
        return;
      } catch {
        /* try the next candidate */
      }
    }
  }

  async listDir(relDir: string): Promise<FsEntry[]> {
    const root = this.requireRoot();
    const abs = relDir === '' || relDir === '.' ? root : resolveInside(root, relDir);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    const out: FsEntry[] = [];
    for (const e of entries) {
      if (!e.isDirectory() && !e.isFile()) continue;
      if (LIST_HIDDEN.has(e.name)) continue;
      const rel = path.relative(root, path.join(abs, e.name)).split(path.sep).join('/');
      if (e.isDirectory()) out.push({ name: e.name, path: rel, type: 'dir' });
      else {
        const size = await fsp.stat(path.join(abs, e.name)).then((s) => s.size, () => undefined);
        out.push({ name: e.name, path: rel, type: 'file', ...(size !== undefined ? { size } : {}) });
      }
    }
    // Listing .git / node_modules directly (e.g. a stale tree node) yields nothing as well.
    if (LIST_HIDDEN.has(path.basename(abs)) && abs !== root) return [];
    return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  }

  async readFile(relPath: string): Promise<FileContent> {
    const root = this.requireRoot();
    const abs = resolveInside(root, relPath);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) throw new Error(`File non trovato: ${relPath}`);
    if (!stat.isFile()) throw new Error(`Non è un file: ${relPath}`);
    const truncated = stat.size > MAX_READ_BYTES;
    const handle = await fsp.open(abs, 'r');
    try {
      const len = Math.min(stat.size, MAX_READ_BYTES);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, 0);
      const binary = buf.subarray(0, 8192).includes(0);
      return {
        path: path.relative(root, abs).split(path.sep).join('/'),
        content: binary ? '' : buf.toString('utf8'),
        size: stat.size,
        binary,
        truncated,
      };
    } finally {
      await handle.close();
    }
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const root = this.requireRoot();
    if (typeof content !== 'string') throw new Error('Contenuto del file non valido.');
    const abs = resolveInside(root, relPath, { write: true });
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf8');
    this.notifyChanged();
  }
}
