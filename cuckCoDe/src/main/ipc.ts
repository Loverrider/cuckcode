// IPC registration: every CuckApi method -> ipcMain.handle, with argument validation, plus push broadcast.
import { BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { MODES } from '../shared/modes';
import type { AppInfo, ApprovalDecision, MemoryCategory, MemoryScope, Mode, ThemeSetting, ThinkSetting, VaultArea } from '../shared/types';
import type { AgentRunner } from './agent/agent-runner';
import type { GitService } from './services/git-service';
import type { GpuMonitor } from './services/gpu-monitor';
import { isValidChatId } from './services/chat-store';
import { MEMORY_CATEGORIES, type MemoryService } from './services/memory-service';
import type { BeastModeService } from './services/beast-mode';
import type { ProjectsService } from './services/projects';
import type { ServerManager } from './services/server-manager';
import type { SettingsStore } from './services/settings-store';
import type { TerminalService } from './services/terminal';
import type { VoiceService } from './services/voice-service';
import type { WorkspaceService } from './services/workspace';
import { ALL_AREAS } from './vault/areas';
import { openInObsidian } from './vault/obsidian-open';
import type { VaultService } from './vault/vault-service';

/** Sends a push event to every live renderer. */
export function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
    win.webContents.send(channel, payload);
  }
}

export interface IpcDeps {
  settings: SettingsStore;
  server: ServerManager;
  gpu: GpuMonitor;
  workspace: WorkspaceService;
  git: GitService;
  terminal: TerminalService;
  agent: AgentRunner;
  vault: VaultService;
  projects: ProjectsService;
  voice: VoiceService;
  memory: MemoryService;
  beast: BeastModeService;
  isTrustedUrl(url: string): boolean;
  app: {
    getInfo(): AppInfo;
    setTheme(theme: ThemeSetting): void;
    revealPath(rel: string): Promise<void>;
    pickFolder(): Promise<string | null>;
    onRendererReady(): void;
  };
}

// ---------------------------------------------------------------- validators
function vStr(v: unknown, name: string, max = 4096, allowEmpty = false): string {
  if (typeof v !== 'string') throw new Error(`Argomento non valido: ${name} deve essere una stringa.`);
  if (!allowEmpty && v.trim() === '') throw new Error(`Argomento non valido: ${name} è vuoto.`);
  if (v.length > max) throw new Error(`Argomento non valido: ${name} supera ${max} caratteri.`);
  return v;
}

function vStrArr(v: unknown, name: string, maxItems = 500): string[] {
  if (!Array.isArray(v) || v.length === 0) throw new Error(`Argomento non valido: ${name} deve essere un elenco non vuoto.`);
  if (v.length > maxItems) throw new Error(`Argomento non valido: ${name} ha troppi elementi.`);
  return v.map((x, i) => vStr(x, `${name}[${i}]`, 4096));
}

function vBool(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw new Error(`Argomento non valido: ${name} deve essere booleano.`);
  return v;
}

function vEnum<T extends string>(v: unknown, name: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new Error(`Argomento non valido: ${name} deve essere uno tra ${allowed.join(', ')}.`);
  }
  return v as T;
}

function vObj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`Argomento non valido: ${name} deve essere un oggetto.`);
  return v as Record<string, unknown>;
}

const MODE_IDS = MODES.map((m) => m.id) as readonly Mode[];

export function registerIpc(d: IpcDeps): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown | Promise<unknown>) => {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const url = event.senderFrame?.url ?? '';
      if (!d.isTrustedUrl(url)) throw new Error('Mittente IPC non autorizzato.');
      return fn(...args);
    });
  };

  // app
  handle('app:getInfo', () => d.app.getInfo());
  handle('app:setTheme', (theme) => d.app.setTheme(vEnum<ThemeSetting>(theme, 'theme', ['system', 'light', 'dark'])));
  handle('app:revealPath', (p) => d.app.revealPath(vStr(p, 'path', 4096, true)));
  ipcMain.on('app:rendererReady', (event) => {
    if (d.isTrustedUrl(event.senderFrame?.url ?? '')) d.app.onRendererReady();
  });

  // settings / dialog
  handle('settings:get', () => d.settings.get());
  handle('settings:update', (patch) => d.settings.update(vObj(patch, 'patch')));
  handle('dialog:pickFolder', () => d.app.pickFolder());

  // server
  handle('server:getStatus', () => d.server.getStatus());
  handle('server:start', () => d.server.start());
  handle('server:stop', () => d.server.stop());
  handle('server:restart', () => d.server.restart());
  handle('server:getLogs', () => d.server.getLogs());
  handle('server:clearLogs', () => d.server.clearLogs());

  // gpu
  handle('gpu:get', async () => d.gpu.get() ?? (await d.gpu.query()));

  // workspace
  handle('workspace:open', (p) => d.workspace.open(vStr(p, 'path')));
  handle('workspace:getActive', () => d.workspace.getInfo());
  handle('workspace:listDir', (p) => d.workspace.listDir(vStr(p, 'relDir', 4096, true)));
  handle('workspace:readFile', (p) => d.workspace.readFile(vStr(p, 'relPath')));
  handle('workspace:writeFile', (p, content) => d.workspace.writeFile(vStr(p, 'relPath'), vStr(content, 'content', 16 * 1024 * 1024, true)));

  // git
  const afterGit = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } finally {
      d.workspace.notifyChanged();
    }
  };
  handle('git:status', () => d.git.status());
  handle('git:diff', (p) => d.git.diff(vStr(p, 'path')));
  handle('git:branches', () => d.git.branches());
  handle('git:stage', (p) => afterGit(() => d.git.stage(vStrArr(p, 'paths'))));
  handle('git:unstage', (p) => afterGit(() => d.git.unstage(vStrArr(p, 'paths'))));
  handle('git:commit', (msg, opts) => {
    const o = opts === undefined ? {} : vObj(opts, 'opts');
    const all = o.all === undefined ? false : vBool(o.all, 'opts.all');
    return afterGit(() => d.git.commit(vStr(msg, 'message', 10_000), { all }));
  });
  handle('git:discard', (p) => afterGit(() => d.git.discard(vStrArr(p, 'paths'))));
  handle('git:discardAll', () => afterGit(() => d.git.discardAll()));
  handle('git:listWorktrees', () => d.git.listWorktrees());
  handle('git:createWorktree', (opts) => {
    const o = vObj(opts, 'opts');
    const baseRef = o.baseRef === undefined || o.baseRef === '' ? undefined : vStr(o.baseRef, 'opts.baseRef', 200);
    return afterGit(() => d.git.createWorktree({ name: vStr(o.name, 'opts.name', 100), baseRef }));
  });
  handle('git:switchWorktree', (p) => afterGit(() => d.git.switchWorktree(vStr(p, 'path'))));
  handle('git:removeWorktree', (p, opts) => {
    const o = vObj(opts, 'opts');
    return afterGit(() => d.git.removeWorktree(vStr(p, 'path'), { deleteBranch: vBool(o.deleteBranch, 'opts.deleteBranch') }));
  });
  handle('git:mergeWorktree', (p, opts) => {
    const o = opts === undefined ? {} : vObj(opts, 'opts');
    const commitMessage = o.commitMessage === undefined ? undefined : vStr(o.commitMessage, 'opts.commitMessage', 10_000, true);
    const removeAfter = o.removeAfter === undefined ? undefined : vBool(o.removeAfter, 'opts.removeAfter');
    return afterGit(() => d.git.mergeWorktree(vStr(p, 'path'), { commitMessage, removeAfter }));
  });

  // terminal
  handle('terminal:run', (cmd) => d.terminal.run(vStr(cmd, 'command', 20_000)));
  handle('terminal:kill', (id) => d.terminal.kill(vStr(id, 'id', 100)));

  // agent
  handle('agent:getState', () => d.agent.getState());
  handle('agent:getMessages', () => d.agent.getMessages());
  handle('agent:submit', (text) => {
    const t = vStr(text, 'text', 100_000);
    void d.agent.submit(t); // runs in the background; progress arrives through agent:event
  });
  handle('agent:setMode', (m) => d.agent.setMode(vEnum<Mode>(m, 'mode', MODE_IDS)));
  handle('agent:setThink', (t) => d.agent.setThink(vEnum<ThinkSetting>(t, 'think', ['auto', 'on', 'off'])));
  handle('agent:setAutoApprove', (on) => d.agent.setAutoApprove(vBool(on, 'on')));
  handle('agent:respondApproval', (id, decision) =>
    d.agent.respondApproval(vStr(id, 'messageId', 100), vEnum<ApprovalDecision>(decision, 'decision', ['approve', 'reject', 'approve_session'])),
  );
  handle('agent:stop', () => d.agent.stop());
  handle('agent:removeQueued', (id) => d.agent.removeQueued(vStr(id, 'id', 100)));
  handle('agent:clearQueue', () => d.agent.clearQueue());
  handle('agent:approvePlan', () => {
    void d.agent.approvePlan();
  });
  handle('agent:compact', () => {
    void d.agent.compactNow();
  });
  handle('agent:clear', () => d.agent.clear());
  handle('agent:undoPrompt', (id) => d.agent.undoPrompt(vStr(id, 'messageId', 100)));
  handle('agent:save', (name) => d.agent.save(name === undefined || name === '' ? undefined : vStr(name, 'name', 64)));
  handle('agent:resume', (name) => d.agent.resume(name === undefined || name === '' ? undefined : vStr(name, 'name', 64)));
  handle('agent:listSessions', () => d.agent.listSessions());

  // projects & chats (sidebar)
  const vChatId = (v: unknown): string => {
    const id = vStr(v, 'chatId', 100);
    if (!isValidChatId(id)) throw new Error('Argomento non valido: chatId.');
    return id;
  };
  handle('projects:list', () => d.projects.list());
  handle('projects:add', (p) => d.projects.add(vStr(p, 'path')));
  handle('projects:remove', (root) => d.projects.remove(vStr(root, 'root')));
  handle('projects:listChats', (root) => d.projects.listChats(vStr(root, 'root')));
  handle('projects:getActiveChat', () => d.projects.getActiveChat());
  handle('projects:newChat', (root) => d.projects.newChat(vStr(root, 'root')));
  handle('projects:openChat', (root, id) => d.projects.openChat(vStr(root, 'root'), vChatId(id)));
  handle('projects:renameChat', (root, id, title) => d.projects.renameChat(vStr(root, 'root'), vChatId(id), vStr(title, 'title', 300)));
  handle('projects:deleteChat', (root, id) => d.projects.deleteChat(vStr(root, 'root'), vChatId(id)));
  handle('projects:setCollapsed', (root, collapsed) => d.projects.setCollapsed(vStr(root, 'root'), vBool(collapsed, 'collapsed')));

  // vault brain
  handle('vault:getInfo', () => d.vault.getInfo());
  handle('vault:link', (p, scope) => d.vault.link(vStr(p, 'path'), vEnum(scope, 'scope', ['global', 'project'] as const)));
  handle('vault:unlinkProject', () => d.vault.unlinkProject());
  handle('vault:reindex', () => d.vault.reindex());
  handle('vault:search', (q, area) =>
    d.vault.searchHybrid(vStr(q, 'query', 500), area === undefined || area === null || area === '' ? undefined : vEnum<VaultArea>(area, 'area', ALL_AREAS)),
  );
  handle('vault:suggest', (prefix) => d.vault.suggest(vStr(prefix, 'prefix', 200, true)));
  handle('vault:readNote', (p, heading) =>
    d.vault.readNote(vStr(p, 'path', 1024), heading === undefined || heading === null || heading === '' ? undefined : vStr(heading, 'heading', 300)),
  );
  handle('vault:getTurnContext', () => d.vault.getTurnContext());
  handle('vault:openInObsidian', (p) => openInObsidian(d.vault.isActive() ? d.vault.getRoot() : null, vStr(p, 'path', 4096), (url) => shell.openExternal(url)));
  handle('vault:setPinned', (id, pinned) => d.vault.setPinned(vStr(id, 'id', 1200), vBool(pinned, 'pinned')));
  handle('vault:setExcluded', (id, excluded) => d.vault.setExcluded(vStr(id, 'id', 1200), vBool(excluded, 'excluded')));
  handle('vault:listLessons', () => d.vault.listLessons());
  handle('vault:saveLesson', (id) => d.vault.saveLesson(vStr(id, 'id', 100)));
  handle('vault:discardLesson', (id) => d.vault.discardLesson(vStr(id, 'id', 100)));
  handle('vault:inspectNote', (p) => d.vault.inspectNote(vStr(p, 'filePath', 2048)));
  handle('vault:goalFromNote', async (p, opts) => {
    const o = vObj(opts, 'opts');
    const spec = await d.vault.buildGoalFromNote(vStr(p, 'filePath', 2048), vBool(o.tickInNote, 'opts.tickInNote'));
    void d.agent.startGoalFromNote(spec); // runs in the background; progress arrives through agent:event
  });

  // voice dictation (offline Whisper + Qwen4 correction)
  handle('voice:getStatus', () => d.voice.getStatus());
  handle('voice:transcribe', (wavBase64, opts) => {
    const b64 = vStr(wavBase64, 'wavBase64', 36 * 1024 * 1024);
    const o = opts === undefined ? {} : vObj(opts, 'opts');
    const lang = o.lang === undefined ? undefined : vEnum(o.lang, 'opts.lang', ['it', 'en', 'auto'] as const);
    const correct = o.correct === undefined ? undefined : vBool(o.correct, 'opts.correct');
    return d.voice.transcribe(b64, { lang, correct });
  });

  // beast mode (the safety guard lives in BeastModeService; the renderer only picks scan keys)
  handle('beast:scan', () => d.beast.scan());
  handle('beast:kill', (scanId, keys) => d.beast.kill(vStr(scanId, 'scanId', 100), vStrArr(keys, 'keys', 500)));
  handle('beast:cancel', () => d.beast.cancel());

  // persistent memory (JSON + Vault mirror)
  handle('memory:getSnapshot', () => d.memory.getSnapshot());
  handle('memory:search', (q, proj) =>
    d.memory.search(
      vStr(q, 'query', 500, true),
      proj === undefined || proj === null || proj === '' ? null : vStr(proj, 'projectRoot', 1024),
    ),
  );
  handle('memory:addFact', async (input) => {
    const o = vObj(input, 'input');
    const category = vEnum<MemoryCategory>(o.category, 'input.category', MEMORY_CATEGORIES);
    const text = vStr(o.text, 'input.text', 1000);
    const scope = o.scope === undefined ? undefined : vEnum<MemoryScope>(o.scope, 'input.scope', ['global', 'project'] as const);
    const projectRoot = o.projectRoot === undefined || o.projectRoot === null || o.projectRoot === '' ? null : vStr(o.projectRoot, 'input.projectRoot', 1024);
    const saved = await d.memory.addFact({ category, text, scope, projectRoot, pinned: true, source: 'user' });
    d.agent.notifyMemoryFact(saved.category, saved.text);
    return saved;
  });
  handle('memory:deleteFact', (id) => d.memory.deleteFact(vStr(id, 'id', 100)));
  handle('memory:sync', () => d.memory.syncFromDisk());
}
