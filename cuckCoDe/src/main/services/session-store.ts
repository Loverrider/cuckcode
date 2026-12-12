// Session persistence: <sessionsDir>/<sha1(root)[:12]>/<name>.json (no electron).
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Mode, SessionInfo, ThinkSetting, TodoItem, UiMessage } from '../../shared/types';
import type { ChatMessage } from '../agent/chat-types';
import type { ArchiveRef } from '../agent/task-state';

export interface SessionFile {
  version: 1;
  name: string;
  savedAt: number;
  workspace: string;
  mode: Mode;
  think: ThinkSetting;
  autoApprove: boolean;
  messages: ChatMessage[];
  ui: UiMessage[];
  todos: TodoItem[];
  lastPlan: string | null;
  planNotePath?: string | null;
  planNoteHash?: string | null;
  compactions: number;
  archive?: ArchiveRef[];
}

export function workspaceHash(root: string): string {
  const norm = path.resolve(root);
  return createHash('sha1')
    .update(process.platform === 'win32' ? norm.toLowerCase() : norm)
    .digest('hex')
    .slice(0, 12);
}

export function sanitizeSessionName(name: string | undefined | null): string {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 64);
  return cleaned || 'latest';
}

export class SessionStore {
  constructor(private readonly sessionsDir: string) {}

  dirFor(root: string): string {
    return path.join(this.sessionsDir, workspaceHash(root));
  }

  fileFor(root: string, name: string): string {
    return path.join(this.dirFor(root), `${sanitizeSessionName(name)}.json`);
  }

  async save(root: string, data: Omit<SessionFile, 'version' | 'savedAt' | 'workspace'>): Promise<SessionInfo> {
    const name = sanitizeSessionName(data.name);
    const file: SessionFile = { ...data, name, version: 1, savedAt: Date.now(), workspace: root };
    await fsp.mkdir(this.dirFor(root), { recursive: true });
    const target = this.fileFor(root, name);
    const tmp = `${target}.tmp`;
    // Flushed before the rename: after a power loss at night an unflushed file can read back as zeros (seen on 11/12),
    // which would make the autosave of an unattended /goal unrecoverable.
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(JSON.stringify(file), 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, target);
    return this.toInfo(file);
  }

  async load(root: string, name: string): Promise<SessionFile> {
    const target = this.fileFor(root, name);
    let raw: string;
    try {
      raw = await fsp.readFile(target, 'utf8');
    } catch {
      throw new Error(`Sessione non trovata: ${sanitizeSessionName(name)}`);
    }
    const data = JSON.parse(raw) as SessionFile;
    if (!data || data.version !== 1 || !Array.isArray(data.messages)) throw new Error('File di sessione non valido.');
    return data;
  }

  async list(root: string): Promise<SessionInfo[]> {
    const dir = this.dirFor(root);
    let names: string[];
    try {
      names = (await fsp.readdir(dir)).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out: SessionInfo[] = [];
    for (const n of names) {
      try {
        const data = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')) as SessionFile;
        if (data?.version === 1) out.push(this.toInfo(data));
      } catch {
        /* skip corrupt files */
      }
    }
    return out.sort((a, b) => b.savedAt - a.savedAt);
  }

  private toInfo(f: SessionFile): SessionInfo {
    return { name: f.name, savedAt: f.savedAt, workspace: f.workspace, mode: f.mode, messageCount: f.ui.length };
  }
}
