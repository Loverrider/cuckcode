import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgentRunner, SWITCH_BLOCKED_TEXT } from '../src/main/agent/agent-runner';
import { ChatStore } from '../src/main/services/chat-store';
import { GitService } from '../src/main/services/git-service';
import { ProjectsService, projectKeyOf } from '../src/main/services/projects';
import { SettingsStore } from '../src/main/services/settings-store';
import { WorkspaceService } from '../src/main/services/workspace';
import type { AgentEvent } from '../src/shared/types';
import { GIT_TEST_CONFIG, git, makeTempDir, removeDir, startMockLlama, waitFor, type MockLlama } from './helpers/harness';

let mock: MockLlama;
const dirs: string[] = [];

function tempDir(prefix = 'cuck-proj'): string {
  const d = makeTempDir(prefix);
  dirs.push(d);
  return d;
}

beforeAll(async () => {
  mock = await startMockLlama({ port: 0 });
});

afterAll(async () => {
  await mock.close();
});

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
  mock.requests.length = 0;
});

function createEnv(opts: { initialSettings?: Record<string, unknown>; throttleMs?: number } = {}) {
  const base = tempDir('cuck-proj-env');
  const settingsFile = path.join(base, 'settings.json');
  const chatsDir = path.join(base, 'chats');
  const sessionsDir = path.join(base, 'sessions');
  if (opts.initialSettings) {
    fs.writeFileSync(settingsFile, JSON.stringify({ serverUrl: mock.url, ...opts.initialSettings }), 'utf8');
  } else {
    fs.writeFileSync(settingsFile, JSON.stringify({ serverUrl: mock.url }), 'utf8');
  }
  const settings = new SettingsStore(settingsFile);
  const chats = new ChatStore(chatsDir);
  let workspace: WorkspaceService;
  const gitService = new GitService(
    { getRoot: () => workspace.getRoot(), setRoot: (p) => workspace.setActiveRoot(p) },
    { configArgs: GIT_TEST_CONFIG },
  );
  workspace = new WorkspaceService({ git: gitService, settings, onChanged: () => undefined });
  const events: AgentEvent[] = [];
  let projectsChanged = 0;
  let projects: ProjectsService;
  const agent = new AgentRunner({
    getRoot: () => workspace.getRoot(),
    getProjectRoot: () => projectKeyOf(workspace.getInfo()) ?? workspace.getRoot(),
    onChatChanged: () => projects.onChatChanged(),
    chats,
    getSettings: () => settings.get(),
    emit: (e) => events.push(e),
    onWorkspaceChanged: () => undefined,
    serverUrl: () => settings.get().serverUrl,
    getNCtx: () => 16384,
    sessionsDir,
    git: gitService,
    getModelAlias: () => 'qwen4-mock',
  });
  projects = new ProjectsService({
    settings,
    chats,
    agent,
    workspace,
    emitChanged: () => {
      projectsChanged++;
    },
    throttleMs: opts.throttleMs ?? 30,
  });
  return {
    base,
    settingsFile,
    settings,
    chats,
    workspace,
    gitService,
    agent,
    projects,
    events,
    get projectsChanged() {
      return projectsChanged;
    },
    dispose() {
      agent.stop();
      projects.dispose();
    },
  };
}

describe('SettingsStore v3 projects migration', () => {
  it('migrates existing folders from recentWorkspaces when settings.projects is absent', () => {
    const base = tempDir('cuck-migrate');
    const dirA = path.join(base, 'repoA');
    const dirB = path.join(base, 'repoB');
    const missing = path.join(base, 'gone');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const file = path.join(base, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ recentWorkspaces: [dirA, missing, dirB, dirA.toUpperCase()] }), 'utf8');

    const store = new SettingsStore(file);
    expect(store.get().projects).toEqual([dirA, dirB]);
  });

  it('does NOT re-populate projects if settings.json explicitly has projects: []', () => {
    const base = tempDir('cuck-migrate-empty');
    const dirA = path.join(base, 'repoA');
    fs.mkdirSync(dirA);
    const file = path.join(base, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ recentWorkspaces: [dirA], projects: [] }), 'utf8');

    const store = new SettingsStore(file);
    expect(store.get().projects).toEqual([]);
  });
});

describe('ProjectsService & auto-saved chats', () => {
  it('add/remove projects: empty chat not written until first message; remove keeps chats on disk', async () => {
    const env = createEnv();
    try {
      const projA = path.join(env.base, 'projA');
      fs.mkdirSync(projA);

      const info = await env.projects.add(projA);
      expect(info).toMatchObject({ root: projA, name: 'projA', chatCount: 0, missing: false });
      const active = env.projects.getActiveChat()!;
      expect(active.persisted).toBe(false);
      expect(await env.projects.listChats(projA)).toEqual([]);

      // First message persists the chat automatically with derived title
      await env.agent.submit('/plan [[Spec]] progetta la cache');
      const after = env.projects.getActiveChat()!;
      expect(after.persisted).toBe(true);
      const chats = await env.projects.listChats(projA);
      expect(chats).toHaveLength(1);
      expect(chats[0]).toMatchObject({ id: after.chatId, title: 'progetta la cache' });

      // Removing from sidebar leaves saved chats on disk intact
      await env.projects.remove(projA);
      expect(await env.projects.list()).toEqual([]);
      expect(await env.chats.exists(projA, after.chatId)).toBe(true);
    } finally {
      env.dispose();
    }
  });

  it('uses mainWorktree as project key for linked git worktrees', async () => {
    const env = createEnv();
    try {
      const repo = path.join(env.base, 'repo');
      fs.mkdirSync(repo);
      git(repo, 'init', '-q');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'init\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'init');

      await env.projects.add(repo);
      const wt = await env.gitService.createWorktree({ name: 'feat-x' });
      expect(env.workspace.getInfo()?.isWorktree).toBe(true);
      expect(projectKeyOf(env.workspace.getInfo())).toBe(repo);

      await env.agent.submit('lavoro sul worktree');
      // Chat is stored under the mainWorktree key, not the linked worktree path
      expect(await env.projects.listChats(repo)).toHaveLength(1);
      expect(await env.projects.listChats(wt.path)).toEqual([]);
    } finally {
      env.dispose();
    }
  });

  it('openChat restores LLM+UI messages, todos, lastPlan, planReady, goal, compactions and emits messages:reset + state', async () => {
    const env = createEnv();
    try {
      const projA = path.join(env.base, 'projA');
      const projB = path.join(env.base, 'projB');
      fs.mkdirSync(projA);
      fs.mkdirSync(projB);

      await env.projects.add(projA);
      await env.agent.submit('/goal [[goal]] crea goal.txt');
      await env.agent.submit('/plan scrivi piano di test');
      const chatA = env.projects.getActiveChat()!;
      const msgsBefore = env.agent.getMessages();
      const stateBefore = env.agent.getState();
      expect(stateBefore.todos).toHaveLength(2);
      expect(stateBefore.planReady).toBe(true);
      expect(stateBefore.lastPlan).toBeTruthy();
      expect(stateBefore.goal?.phase).toBe('done');

      // Switch to project B
      await env.projects.add(projB);
      expect(env.workspace.getRoot()).toBe(projB);
      expect(env.agent.getMessages()).toEqual([]);

      // Reopen chat A -> switches workspace back and restores everything
      const evStart = env.events.length;
      await env.projects.openChat(projA, chatA.chatId);
      expect(env.workspace.getRoot()).toBe(projA);
      expect(env.agent.getMessages().map((m) => m.id)).toEqual(msgsBefore.map((m) => m.id));
      const restored = env.agent.getState();
      expect(restored.todos).toEqual(stateBefore.todos);
      expect(restored.lastPlan).toBe(stateBefore.lastPlan);
      expect(restored.planReady).toBe(true);
      expect(restored.goal?.phase).toBe('done');
      const slice = env.events.slice(evStart);
      expect(slice.some((e) => e.type === 'messages:reset' && e.messages.length === msgsBefore.length)).toBe(true);
      expect(slice.some((e) => e.type === 'state' && e.state.chatId === chatA.chatId)).toBe(true);

      // LLM history is restored: next request contains previous tool messages
      await env.agent.submit('continua da dove eravamo rimasti');
      expect(mock.requests.at(-1)?.messages.some((m) => m.role === 'tool')).toBe(true);
    } finally {
      env.dispose();
    }
  });

  it('refuses openChat/newChat/add/delete-active while agent is running with exact message, but allows deleting non-active chat', async () => {
    const env = createEnv();
    try {
      const projA = path.join(env.base, 'projA');
      fs.mkdirSync(projA);
      await env.projects.add(projA);
      await env.agent.submit('prima chat salvata');
      const chat1 = env.projects.getActiveChat()!;

      const chat2 = await env.projects.newChat(projA);
      const run = env.agent.submit('[[slow]] operazione lunga');
      await waitFor(() => env.agent.getState().running);

      await expect(env.projects.openChat(projA, chat1.chatId)).rejects.toThrow(SWITCH_BLOCKED_TEXT);
      await expect(env.projects.newChat(projA)).rejects.toThrow(SWITCH_BLOCKED_TEXT);
      await expect(env.projects.add(projA)).rejects.toThrow(SWITCH_BLOCKED_TEXT);
      await expect(env.projects.deleteChat(projA, chat2.chatId)).rejects.toThrow(SWITCH_BLOCKED_TEXT);

      // Deleting a non-active chat is allowed while running
      await env.projects.deleteChat(projA, chat1.chatId);
      expect(await env.chats.exists(projA, chat1.chatId)).toBe(false);

      env.agent.stop();
      await run;
    } finally {
      env.dispose();
    }
  });

  it('startup opens lastChat, falls back to first existing project, and CUCK_OPEN_WORKSPACE takes precedence', async () => {
    const base = tempDir('cuck-startup');
    const projA = path.join(base, 'projA');
    const projB = path.join(base, 'projB');
    const projEnv = path.join(base, 'projEnv');
    fs.mkdirSync(projA);
    fs.mkdirSync(projB);
    fs.mkdirSync(projEnv);

    // 1. Create a saved chat in projA
    const env1 = createEnv();
    let savedChatId = '';
    try {
      await env1.projects.add(projA);
      await env1.agent.submit('messaggio persistito');
      savedChatId = env1.projects.getActiveChat()!.chatId;
    } finally {
      env1.dispose();
    }

    // 2. Startup with lastChat pointing to savedChatId reopens it
    const env2 = createEnv({ initialSettings: { projects: [projA, projB], lastChat: { projectRoot: projA, chatId: savedChatId } } });
    try {
      // copy chat file into env2's chats dir
      fs.cpSync(path.join(env1.base, 'chats'), path.join(env2.base, 'chats'), { recursive: true });
      await env2.projects.start(null);
      expect(env2.workspace.getRoot()).toBe(projA);
      expect(env2.projects.getActiveChat()?.chatId).toBe(savedChatId);
      expect(env2.agent.getMessages().length).toBeGreaterThan(0);
    } finally {
      env2.dispose();
    }

    // 3. Startup with CUCK_OPEN_WORKSPACE takes precedence over lastChat
    const env3 = createEnv({ initialSettings: { projects: [projA], lastChat: { projectRoot: projA, chatId: savedChatId } } });
    try {
      fs.cpSync(path.join(env1.base, 'chats'), path.join(env3.base, 'chats'), { recursive: true });
      await env3.projects.start(projEnv);
      expect(env3.workspace.getRoot()).toBe(projEnv);
      expect(env3.projects.getActiveChat()?.persisted).toBe(false);
    } finally {
      env3.dispose();
    }

    // 4. Startup with missing lastChat falls back to first existing project with empty chat
    const missingDir = path.join(base, 'does-not-exist');
    const env4 = createEnv({ initialSettings: { projects: [missingDir, projB], lastChat: { projectRoot: missingDir, chatId: 'missing-id' } } });
    try {
      await env4.projects.start(null);
      expect(env4.workspace.getRoot()).toBe(projB);
      expect(env4.projects.getActiveChat()?.persisted).toBe(false);
    } finally {
      env4.dispose();
    }

    // 5. Fresh startup with zero projects NEVER auto-adds or opens any default folder (even if lastWorkspace is set)
    const env5 = createEnv({ initialSettings: { projects: [], lastWorkspace: projA, lastChat: { projectRoot: projA, chatId: savedChatId } } });
    try {
      await env5.projects.start(null);
      expect(env5.workspace.getRoot()).toBeNull();
      expect(await env5.projects.list()).toEqual([]);
      expect(env5.projects.getActiveChat()).toBeNull();
      // Chat works cleanly even with no project open
      await env5.agent.submit('ciao senza progetto');
      expect(env5.agent.getMessages().some((m) => m.kind === 'assistant')).toBe(true);
      await env5.agent.clear();
      expect(env5.agent.getMessages()).toEqual([]);
    } finally {
      env5.dispose();
    }
  });

  it('removing the last project clears lastChat/lastWorkspace so next startup stays empty', async () => {
    const env = createEnv();
    try {
      const projA = path.join(env.base, 'projA');
      fs.mkdirSync(projA);
      await env.projects.add(projA);
      await env.agent.submit('messaggio prima di rimuovere');
      await env.projects.remove(projA);
      expect(env.settings.get().projects).toEqual([]);
      expect(env.settings.get().lastChat).toBeNull();
      expect(env.settings.get().lastWorkspace).toBeNull();
    } finally {
      env.dispose();
    }
  });

  it('/clear updates lastChat via onChatChanged and throttles projectsChanged notifications', async () => {
    const env = createEnv({ throttleMs: 60 });
    try {
      const projA = path.join(env.base, 'projA');
      fs.mkdirSync(projA);
      await env.projects.add(projA);
      await env.agent.submit('primo messaggio');
      const id1 = env.projects.getActiveChat()!.chatId;
      expect(env.settings.get().lastChat?.chatId).toBe(id1);

      await env.agent.submit('/clear');
      const id2 = env.projects.getActiveChat()!.chatId;
      expect(id2).not.toBe(id1);
      expect(env.settings.get().lastChat?.chatId).toBe(id2);

      // Coalesce burst of notify() calls into a single throttled emit
      const before = env.projectsChanged;
      env.projects.notify();
      env.projects.notify();
      env.projects.notify();
      expect(env.projectsChanged).toBe(before);
      await new Promise((r) => setTimeout(r, 120));
      expect(env.projectsChanged).toBe(before + 1);
    } finally {
      env.dispose();
    }
  });

  it('opening, switching away from, or renaming an old chat preserves updatedAt until a new message arrives', async () => {
    const env = createEnv();
    try {
      const projA = path.join(env.base, 'projA');
      fs.mkdirSync(projA);
      await env.projects.add(projA);
      await env.agent.submit('vecchia chat');
      const oldId = env.projects.getActiveChat()!.chatId;

      // Backdate the saved chat to 2 hours ago
      const oldFile = await env.chats.load(projA, oldId);
      expect(oldFile).not.toBeNull();
      const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
      await env.chats.save({ ...oldFile!, updatedAt: twoHoursAgo });

      // Start a newer chat, then open the old chat, rename it, and switch away again
      await env.projects.newChat(projA);
      await env.agent.submit('chat recente');
      const newId = env.projects.getActiveChat()!.chatId;

      await env.projects.openChat(projA, oldId);
      await env.projects.renameChat(projA, oldId, 'Vecchia chat rinominata');
      await env.projects.openChat(projA, newId);

      const listBeforeMsg = await env.projects.listChats(projA);
      const oldSummary = listBeforeMsg.find((c) => c.id === oldId)!;
      expect(oldSummary.updatedAt).toBe(twoHoursAgo);
      expect(listBeforeMsg[0].id).toBe(newId);

      // Sending a new message in the old chat DOES bump updatedAt
      await env.projects.openChat(projA, oldId);
      await env.agent.submit('nuovo messaggio reale');
      const listAfterMsg = await env.projects.listChats(projA);
      const updatedOld = listAfterMsg.find((c) => c.id === oldId)!;
      expect(updatedOld.updatedAt).toBeGreaterThan(twoHoursAgo);
      expect(listAfterMsg[0].id).toBe(oldId);
    } finally {
      env.dispose();
    }
  });
});
