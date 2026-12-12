// Auto-saved chats: <chatsDir>/<sha1(projectKey)[:12]>/<chatId>.json (no electron: the base dir is injected).
import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChatSummary, GoalState, TodoItem, UiMessage } from '../../shared/types';
import { parseSlash } from '../../shared/modes';
import type { ChatMessage } from '../agent/chat-types';
import { stripReasoning } from '../agent/context';
import type { ArchiveRef } from '../agent/task-state';

export const TITLE_MAX = 60;
export const DEFAULT_TITLE = 'Nuova chat';
const RENAME_MAX = 120;
const CHAT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/i;

export interface ChatFile {
  version: 1;
  id: string;
  projectRoot: string;
  title: string;
  /** true after a manual rename: the title is no longer re-derived from the first message. */
  titleCustom: boolean;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  ui: UiMessage[];
  todos: TodoItem[];
  lastPlan: string | null;
  planReady: boolean;
  /** Plan note in the vault + hash of what the app wrote (back-compatible: missing = no note). */
  planNotePath?: string | null;
  planNoteHash?: string | null;
  goal: GoalState | null;
  compactions: number;
  /** Archived turns of every lossless compaction (back-compatible: missing = none). */
  archive?: ArchiveRef[];
}

// ---------------------------------------------------------------- pure helpers
/** Project key used for hashing/comparison: absolute, no trailing separator, case-insensitive on Windows. */
export function normalizeProjectKey(root: string, platform: NodeJS.Platform = process.platform): string {
  const abs = platform === 'win32' ? path.win32.resolve(root) : path.resolve(root);
  return platform === 'win32' ? abs.toLowerCase() : abs;
}

export function sameProject(a: string, b: string): boolean {
  return normalizeProjectKey(a) === normalizeProjectKey(b);
}

export function projectDirName(root: string, platform: NodeJS.Platform = process.platform): string {
  return createHash('sha1').update(normalizeProjectKey(root, platform)).digest('hex').slice(0, 12);
}

/** Time-sortable random id (base36 timestamp + 32 random bits), file-system safe. */
export function newChatId(now = Date.now()): string {
  return `${now.toString(36).padStart(9, '0')}-${randomBytes(4).toString('hex')}`;
}

export function isValidChatId(id: unknown): id is string {
  return typeof id === 'string' && CHAT_ID_RE.test(id);
}

function squash(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** First user message without any slash command and without [[wikilinks]] (≤ 60 chars, fallback "Nuova chat"). */
export function deriveTitle(text: string | null | undefined): string {
  const raw = String(text ?? '');
  const parsed = parseSlash(raw);
  let t = parsed ? parsed.args : raw.replace(/^\s*\/[a-z][a-z-]*(?=\s|$)/i, '');
  const firstLink = /\[\[([^\]\n]+)\]\]/.exec(t)?.[1] ?? '';
  t = squash(t.replace(/\[\[[^\]\n]*\]\]/g, ' '), TITLE_MAX);
  if (!t && firstLink) t = squash(firstLink, TITLE_MAX); // a message made only of a wikilink keeps the note name
  return t || DEFAULT_TITLE;
}

export function cleanTitle(title: string): string {
  const t = squash(String(title ?? ''), RENAME_MAX);
  if (!t) throw new Error('Il titolo non può essere vuoto.');
  return t;
}

/** An interrupted run can leave assistant tool_calls without results: the server would reject that history. */
export function repairDanglingToolCalls(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    out.push(m);
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue;
    const answered = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j].role === 'tool') {
      const id = messages[j].tool_call_id;
      if (id) answered.add(id);
      out.push(messages[j]);
      j++;
    }
    for (const call of m.tool_calls) {
      if (answered.has(call.id)) continue;
      out.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: 'Interrotto: l’app è stata chiusa prima del risultato.' });
    }
    i = j - 1;
  }
  return out;
}

/**
 * Ensures history is valid before appending a new `user` message (and after reload/stop):
 * 1) Closes any assistant.tool_calls missing tool results.
 * 2) Closes a trailing `tool` turn with an assistant marker (prevents invalid `tool -> user` in Jinja templates).
 * 3) Closes a trailing unanswered `user` turn with an assistant marker (prevents consecutive `user -> user`).
 * 4) Drops interleaved `reasoning_content` of the concluded turns (chat templates ignore it before the last user
 *    query anyway, so the rendered prompt — and llama-server's KV cache — is unchanged while the window is freed).
 */
export function sanitizeHistoryForNextUser(messages: readonly ChatMessage[]): ChatMessage[] {
  const out = stripReasoning(repairDanglingToolCalls(messages));
  const last = out[out.length - 1];
  if (!last) return out;
  if (last.role === 'tool') {
    out.push({ role: 'assistant', content: '[Turno precedente interrotto dall’utente.]' });
  } else if (last.role === 'user') {
    out.push({ role: 'assistant', content: '[Risposta precedente interrotta dall’utente.]' });
  }
  return out;
}

function summaryOf(f: ChatFile): ChatSummary {
  return {
    id: f.id,
    projectRoot: f.projectRoot,
    title: f.title,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    messageCount: f.ui.filter((m) => m.kind === 'user' || m.kind === 'assistant').length,
  };
}

function isChatFile(v: unknown): v is ChatFile {
  const f = v as Partial<ChatFile> | null;
  return !!f && typeof f === 'object' && f.version === 1 && isValidChatId(f.id) && Array.isArray(f.messages) && Array.isArray(f.ui) && typeof f.title === 'string';
}

// ---------------------------------------------------------------- store
export class ChatStore {
  private queue: Promise<unknown> = Promise.resolve();
  /** file path -> summary, valid while size+mtime are unchanged (the sidebar lists on every auto-save). */
  private readonly cache = new Map<string, { sig: string; summary: ChatSummary }>();

  constructor(private readonly chatsDir: string) {}

  dirFor(projectRoot: string): string {
    return path.join(this.chatsDir, projectDirName(projectRoot));
  }

  fileFor(projectRoot: string, id: string): string {
    if (!isValidChatId(id)) throw new Error('Identificativo di chat non valido.');
    return path.join(this.dirFor(projectRoot), `${id}.json`);
  }

  /** Writes serialize through one queue so a delete can never be overtaken by an older pending write. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Atomic write (tmp + rename). The JSON snapshot is taken synchronously, so later mutations never leak into it. */
  save(file: ChatFile): Promise<ChatSummary> {
    const target = this.fileFor(file.projectRoot, file.id);
    const json = JSON.stringify(file);
    const summary = summaryOf(file);
    return this.enqueue(async () => {
      await this.writeAtomic(target, json);
      this.cache.delete(target);
      return summary;
    });
  }

  private async writeAtomic(target: string, json: string): Promise<void> {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async exists(projectRoot: string, id: string): Promise<boolean> {
    if (!isValidChatId(id)) return false;
    return fsp.stat(this.fileFor(projectRoot, id)).then((s) => s.isFile(), () => false);
  }

  async load(projectRoot: string, id: string): Promise<ChatFile> {
    const target = this.fileFor(projectRoot, id);
    let raw: string;
    try {
      raw = await fsp.readFile(target, 'utf8');
    } catch {
      throw new Error('Chat non trovata.');
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error('File di chat non valido.');
    }
    if (!isChatFile(data) || data.id !== id) throw new Error('File di chat non valido.');
    return data;
  }

  /** Newest first; corrupted or foreign files are skipped, never thrown. */
  async list(projectRoot: string): Promise<ChatSummary[]> {
    const dir = this.dirFor(projectRoot);
    let names: string[];
    try {
      names = (await fsp.readdir(dir)).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out: ChatSummary[] = [];
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const st = await fsp.stat(file);
        const sig = `${st.size}:${st.mtimeMs}`;
        const hit = this.cache.get(file);
        if (hit && hit.sig === sig) {
          out.push(hit.summary);
          continue;
        }
        const data: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
        if (!isChatFile(data) || `${data.id}.json` !== name) continue;
        const summary = summaryOf(data);
        this.cache.set(file, { sig, summary });
        out.push(summary);
      } catch {
        /* corrupted file: skipped */
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  }

  /** Renames a saved chat; updatedAt is kept so the list order does not change. */
  rename(projectRoot: string, id: string, title: string): Promise<void> {
    const clean = cleanTitle(title);
    return this.enqueue(async () => {
      const target = this.fileFor(projectRoot, id);
      const file = await this.load(projectRoot, id);
      file.title = clean;
      file.titleCustom = true;
      await this.writeAtomic(target, JSON.stringify(file));
      this.cache.delete(target);
    });
  }

  delete(projectRoot: string, id: string): Promise<void> {
    const target = this.fileFor(projectRoot, id);
    return this.enqueue(async () => {
      await fsp.rm(target, { force: true });
      this.cache.delete(target);
    });
  }

  /** Resolves once every queued write has hit the disk (tests, shutdown). */
  flush(): Promise<void> {
    return this.queue.then(() => undefined);
  }
}
