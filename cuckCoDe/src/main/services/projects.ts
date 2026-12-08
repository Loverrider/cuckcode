// Sidebar model: projects (folders) + their auto-saved chats, and the active-chat switching (no electron).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ActiveChat, ChatSummary, ProjectInfo, WorkspaceInfo } from '../../shared/types';
import type { AgentRunner } from '../agent/agent-runner';
import { isValidChatId, normalizeProjectKey, sameProject, type ChatStore } from './chat-store';
import type { SettingsStore } from './settings-store';

export interface ProjectsDeps {
  settings: Pick<SettingsStore, 'get' | 'update'>;
  chats: ChatStore;
  agent: Pick<AgentRunner, 'assertCanSwitch' | 'newChat' | 'openChat' | 'getActiveChat' | 'renameActiveChat'>;
  workspace: {
    open(dir: string): Promise<WorkspaceInfo>;
    getInfo(): WorkspaceInfo | null;
  };
  /** Pushes `projects:changed` to the renderer (called through a ~300 ms throttle). */
  emitChanged(): void;
  /** Optional persistent memory callback when a chat is deleted. */
  onChatDeleted?(projectRoot: string, chatId: string): void;
  throttleMs?: number;
}

const MAX_PROJECTS = 200;

/** Project key of a workspace: main worktree when there is one, else the root. */
export function projectKeyOf(info: WorkspaceInfo | null): string | null {
  return info ? (info.mainWorktree ?? info.root) : null;
}

function vPath(v: unknown, name = 'path'): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > 1024 || v.includes('\0')) throw new Error(`Percorso non valido: ${name}.`);
  return v;
}

export class ProjectsService {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: ProjectsDeps) {}

  /** Called by AgentRunner when the active chat switches (e.g. /clear) or auto-saves. */
  onChatChanged(): void {
    const active = this.d.agent.getActiveChat();
    if (active) {
      const cur = this.d.settings.get().lastChat;
      if (!cur || cur.chatId !== active.chatId || !sameProject(cur.projectRoot, active.projectRoot)) {
        this.d.settings.update({ lastChat: { projectRoot: active.projectRoot, chatId: active.chatId } });
      }
    }
    this.notify();
  }

  /** Throttled broadcast (trailing edge) for auto-saves, which fire on every message. */
  notify(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.d.emitChanged();
    }, this.d.throttleMs ?? 300);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ------------------------------------------------------------ queries
  async list(): Promise<ProjectInfo[]> {
    const out: ProjectInfo[] = [];
    for (const root of this.d.settings.get().projects) {
      const chats = await this.d.chats.list(root);
      const stat = await fsp.stat(root).catch(() => null);
      const missing = !stat?.isDirectory();
      out.push({
        root,
        name: path.basename(root) || root,
        isGit: !missing && fs.existsSync(path.join(root, '.git')),
        chatCount: chats.length,
        lastActivity: chats[0]?.updatedAt ?? null,
        missing,
      });
    }
    return out;
  }

  async listChats(root: string): Promise<ChatSummary[]> {
    return this.d.chats.list(vPath(root, 'root'));
  }

  getActiveChat(): ActiveChat | null {
    return this.d.agent.getActiveChat();
  }

  // ------------------------------------------------------------ project list
  /** Adds a folder as project (or reuses it), makes it the active workspace and opens a new empty chat. */
  async add(dir: string): Promise<ProjectInfo> {
    vPath(dir);
    this.d.agent.assertCanSwitch();
    const info = await this.d.workspace.open(dir); // validates that the folder exists
    const key = projectKeyOf(info) ?? info.root;
    this.addToList(key);
    await this.startChat(key);
    return (await this.list()).find((p) => sameProject(p.root, key)) ?? { root: key, name: path.basename(key), isGit: info.isGit, chatCount: 0, lastActivity: null, missing: false };
  }

  /** Removes the project from the sidebar only: files and saved chats stay on disk. */
  async remove(root: string): Promise<void> {
    vPath(root, 'root');
    const s = this.d.settings.get();
    const patch: {
      projects: string[];
      collapsedProjects: string[];
      lastChat?: null;
      lastWorkspace?: null;
    } = {
      projects: s.projects.filter((p) => !sameProject(p, root)),
      collapsedProjects: s.collapsedProjects.filter((p) => !sameProject(p, root)),
    };
    if (s.lastChat && sameProject(s.lastChat.projectRoot, root)) patch.lastChat = null;
    if (s.lastWorkspace && sameProject(s.lastWorkspace, root)) patch.lastWorkspace = null;
    this.d.settings.update(patch);
    this.notify();
  }

  setCollapsed(root: string, collapsed: boolean): void {
    vPath(root, 'root');
    const s = this.d.settings.get();
    const rest = s.collapsedProjects.filter((p) => !sameProject(p, root));
    this.d.settings.update({ collapsedProjects: collapsed ? [...rest, root] : rest });
    this.notify();
  }

  // ------------------------------------------------------------ chats
  async newChat(root: string): Promise<ActiveChat> {
    vPath(root, 'root');
    this.d.agent.assertCanSwitch();
    const key = await this.switchTo(root);
    this.addToList(key);
    return this.startChat(key);
  }

  async openChat(root: string, chatId: string): Promise<ActiveChat> {
    vPath(root, 'root');
    if (!isValidChatId(chatId)) throw new Error('Identificativo di chat non valido.');
    this.d.agent.assertCanSwitch();
    const file = await this.d.chats.load(root, chatId);
    const key = await this.switchTo(root);
    this.addToList(key);
    const active = await this.d.agent.openChat(file);
    return this.remember(active);
  }

  async renameChat(root: string, chatId: string, title: string): Promise<void> {
    vPath(root, 'root');
    if (!isValidChatId(chatId)) throw new Error('Identificativo di chat non valido.');
    if (typeof title !== 'string') throw new Error('Titolo non valido.');
    if (this.isActive(root, chatId)) await this.d.agent.renameActiveChat(title);
    else await this.d.chats.rename(root, chatId, title);
    this.notify();
  }

  /** Deleting the active chat opens a fresh empty one in the same project; other chats can go while the agent runs. */
  async deleteChat(root: string, chatId: string): Promise<void> {
    vPath(root, 'root');
    if (!isValidChatId(chatId)) throw new Error('Identificativo di chat non valido.');
    if (this.isActive(root, chatId)) {
      this.d.agent.assertCanSwitch();
      const active = await this.d.agent.newChat(this.d.agent.getActiveChat()?.projectRoot ?? root, { discardCurrent: true });
      await this.d.chats.delete(root, chatId);
      this.d.onChatDeleted?.(root, chatId);
      this.remember(active);
    } else {
      await this.d.chats.delete(root, chatId);
      this.d.onChatDeleted?.(root, chatId);
    }
    this.notify();
  }

  // ------------------------------------------------------------ startup
  /**
   * Chooses the chat shown at launch: CUCK_OPEN_WORKSPACE (E2E) wins and gets a new empty chat; otherwise if the
   * user has added projects, reopens lastChat (when it belongs to a listed project and still exists) or opens a new
   * empty chat in the first existing project. Never auto-adds or opens a default folder when projects is empty.
   */
  async start(envOpen: string | null = null): Promise<void> {
    if (envOpen) {
      try {
        await this.add(envOpen);
        return;
      } catch {
        /* fall through to the stored state */
      }
    }
    const s = this.d.settings.get();
    if (s.projects.length === 0) return;
    const last = s.lastChat;
    const lastListed = !!last && s.projects.some((p) => sameProject(p, last.projectRoot));
    if (last && lastListed && (await this.d.chats.exists(last.projectRoot, last.chatId))) {
      try {
        await this.openChat(last.projectRoot, last.chatId);
        return;
      } catch {
        /* folder gone or file unreadable: try a new chat below */
      }
    }
    const candidates = [lastListed ? last.projectRoot : null, ...s.projects].filter((c): c is string => !!c);
    for (const root of candidates) {
      try {
        await this.newChat(root);
        return;
      } catch {
        /* missing folder: next candidate */
      }
    }
  }

  // ------------------------------------------------------------ internals
  private isActive(root: string, chatId: string): boolean {
    const active = this.d.agent.getActiveChat();
    return !!active && active.chatId === chatId && sameProject(active.projectRoot, root);
  }

  /** Switches the workspace only when the active one does not already belong to this project. */
  private async switchTo(root: string): Promise<string> {
    const current = projectKeyOf(this.d.workspace.getInfo());
    if (current && normalizeProjectKey(current) === normalizeProjectKey(root)) return current;
    const info = await this.d.workspace.open(root);
    return projectKeyOf(info) ?? info.root;
  }

  private addToList(key: string): void {
    const s = this.d.settings.get();
    if (s.projects.some((p) => sameProject(p, key))) return;
    if (s.projects.length >= MAX_PROJECTS) throw new Error('Troppi progetti: rimuovine qualcuno dalla lista.');
    this.d.settings.update({ projects: [...s.projects, key] });
    this.notify();
  }

  private async startChat(key: string): Promise<ActiveChat> {
    const active = await this.d.agent.newChat(key);
    return this.remember(active);
  }

  private remember(active: ActiveChat | null): ActiveChat {
    if (!active) throw new Error('Nessun progetto attivo.');
    this.d.settings.update({ lastChat: { projectRoot: active.projectRoot, chatId: active.chatId } });
    this.notify();
    return active;
  }
}
