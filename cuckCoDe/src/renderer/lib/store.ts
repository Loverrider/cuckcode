import { create } from 'zustand';
import type {
  AgentEvent,
  AgentState,
  ApprovalDecision,
  DiffViewMode,
  GitStatus,
  ActiveChat,
  ChatSummary,
  GpuStats,
  LessonDraft,
  MemoryCategory,
  MemoryScope,
  MemorySnapshot,
  ProjectInfo,
  ServerStatus,
  Settings,
  ThemeSetting,
  UiMessage,
  VaultEvent,
  VaultInfo,
  VaultTurnContext,
  VoiceStatus,
  WorkspaceInfo,
  Worktree,
  DroppedNoteInfo,
} from '../../shared/types';
import { api } from './api';
import { cleanError } from './errors';
import { samePath } from './format';

export type PanelTab = 'changes' | 'editor' | 'vault' | 'memory';
export type DrawerTab = 'terminal' | 'logs';
export type ToastLevel = 'info' | 'success' | 'warn' | 'error';

export const DRAWER_MIN = 140;
export const DRAWER_MAX_FRACTION = 0.5;

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  level: ToastLevel;
  text: string;
  action?: ToastAction;
}

export interface TermChunk {
  key: number;
  stream: 'stdout' | 'stderr' | 'system' | 'input';
  data: string;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
}

export type DialogState =
  | { kind: 'settings' }
  | { kind: 'newWorktree' }
  | { kind: 'merge'; path: string; branch: string | null }
  | { kind: 'linkVault'; path: string }
  | { kind: 'notePreview'; path: string; heading?: string | null; title?: string }
  | { kind: 'goalDrop'; info: DroppedNoteInfo }
  | { kind: 'beast' }
  | null;

const DEFAULT_AGENT: AgentState = {
  mode: 'code',
  think: 'on',
  thinkActive: true,
  autoApprove: true,
  sessionApproved: false,
  running: false,
  phase: 'idle',
  goal: null,
  todos: [],
  context: { used: 0, max: 16384, pct: 0, compactions: 0, threshold: 0.72 },
  lastPlan: null,
  planReady: false,
  sessionName: null,
  tokPerSec: null,
  queue: [],
};

const DEFAULT_SERVER: ServerStatus = {
  state: 'offline',
  managed: false,
  pid: null,
  baseUrl: 'http://127.0.0.1:8080',
  model: null,
  nCtx: null,
  lastError: null,
  since: 0,
};

const LOG_CAP = 3000;
const TERM_CAP = 2500;
const exitedRuns = new Set<string>();
/** True when a terminal run already exited (its exit event raced ahead of run()). */
export function hasExited(id: string): boolean {
  return exitedRuns.has(id);
}
let toastSeq = 0;
let termSeq = 0;

interface Store {
  settings: Settings | null;
  agent: AgentState;
  messages: UiMessage[];
  server: ServerStatus;
  gpu: GpuStats | null;
  workspace: WorkspaceInfo | null;
  git: GitStatus | null;
  worktrees: Worktree[];
  projects: ProjectInfo[];
  chats: Record<string, ChatSummary[]>;
  activeChat: ActiveChat | null;
  logs: string[];
  terminal: TermChunk[];
  activeRun: string | null;
  resolvedTheme: 'light' | 'dark';
  ready: boolean;

  // vault brain
  vaultInfo: VaultInfo | null;
  vaultTurn: VaultTurnContext | null;
  vaultExcluded: string[];
  lessons: LessonDraft[];

  // voice & persistent memory
  voiceStatus: VoiceStatus | null;
  memory: MemorySnapshot | null;

  // ui
  sidebarVisible: boolean;
  rightVisible: boolean;
  panelTab: PanelTab;
  panelWidth: number;
  drawerOpen: boolean;
  drawerHeight: number;
  drawerTab: DrawerTab;
  diffView: DiffViewMode;
  selectedChange: string | null;
  openRequest: { path: string; n: number } | null;
  activeFile: string | null;
  toasts: Toast[];
  confirm: ConfirmRequest | null;
  dialog: DialogState;
  serverBusy: boolean;
  composerDraft: { text: string; seq: number } | null;

  // actions
  toast: (level: ToastLevel, text: string, action?: ToastAction) => void;
  dismissToast: (id: number) => void;
  askConfirm: (req: ConfirmRequest) => void;
  closeConfirm: () => void;
  openDialog: (d: DialogState) => void;
  setResolvedTheme: (t: 'light' | 'dark') => void;
  setTheme: (t: ThemeSetting) => void;
  patchSettings: (patch: Partial<Settings>) => Promise<void>;
  toggleSidebar: () => void;
  toggleRight: () => void;
  setPanelTab: (tab: PanelTab) => void;
  setPanelWidth: (w: number, persist?: boolean) => void;
  toggleDrawer: () => void;
  setDrawerTab: (tab: DrawerTab) => void;
  showDrawerTab: (tab: DrawerTab) => void;
  setDrawerHeight: (h: number, persist?: boolean) => void;
  setActiveFile: (path: string | null) => void;
  setDiffView: (v: DiffViewMode) => void;
  selectChange: (path: string | null) => void;
  openFile: (path: string) => void;
  openFileOrDiff: (path: string) => void;
  refreshGit: () => Promise<void>;
  refreshWorktrees: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshChats: (root: string) => Promise<void>;
  newChat: (root?: string) => Promise<void>;
  openChat: (root: string, chatId: string) => Promise<void>;
  renameChat: (root: string, chatId: string, title: string) => Promise<void>;
  deleteChat: (root: string, chatId: string) => Promise<void>;
  setCollapsed: (root: string, collapsed: boolean) => Promise<void>;
  addProject: () => Promise<void>;
  removeProject: (root: string) => Promise<void>;
  serverAction: (kind: 'start' | 'stop' | 'restart') => Promise<void>;
  clearLogs: () => Promise<void>;
  termAppend: (stream: TermChunk['stream'], data: string) => void;
  termClear: () => void;
  setActiveRun: (id: string | null) => void;
  submit: (text: string) => Promise<void>;
  undoPrompt: (messageId: string) => Promise<void>;
  respondApproval: (id: string, d: ApprovalDecision) => void;
  stopAgent: () => void;
  removeQueued: (id: string) => void;
  clearQueue: () => void;
  handleAgentEvent: (e: AgentEvent) => void;
  // vault
  handleVaultEvent: (e: VaultEvent) => void;
  startLinkVault: () => Promise<void>;
  saveLesson: (id: string) => Promise<void>;
  discardLesson: (id: string) => Promise<void>;
  togglePinned: (id: string) => Promise<void>;
  toggleExcluded: (id: string) => Promise<void>;
  // memory
  refreshMemory: () => Promise<void>;
  syncMemory: () => Promise<void>;
  addMemoryFact: (input: { category: MemoryCategory; text: string; scope?: MemoryScope; projectRoot?: string | null }) => Promise<void>;
  deleteMemoryFact: (id: string) => Promise<void>;
}

/** Max drawer height: half of the area under the toolbar. */
export function drawerMaxHeight(): number {
  return Math.max(DRAWER_MIN, Math.round((window.innerHeight - 44) * DRAWER_MAX_FRACTION));
}

function guard<T>(p: Promise<T>, fail: (msg: string) => void): Promise<T | undefined> {
  return p.catch((e: unknown) => {
    fail(cleanError(e));
    return undefined;
  });
}

/** Root of the project the active chat belongs to (falls back to the workspace's main worktree). */
export function activeProjectRoot(s: Pick<Store, 'activeChat' | 'workspace' | 'projects'>): string | null {
  return s.activeChat?.projectRoot ?? s.workspace?.mainWorktree ?? s.workspace?.root ?? s.projects[0]?.root ?? null;
}

/** Re-reads messages + agent state after a chat switch (does not rely on the backend having pushed them already). */
async function adoptChat(active: ActiveChat): Promise<void> {
  useStore.setState({ activeChat: active });
  await syncAgent();
  await useStore.getState().refreshProjects();
}

async function syncAgent(): Promise<void> {
  const [agent, messages] = await Promise.all([api.agent.getState().catch(() => null), api.agent.getMessages().catch(() => null)]);
  useStore.setState((s) => ({ agent: agent ?? s.agent, messages: messages ?? s.messages }));
}

export const useStore = create<Store>((set, get) => {
  const fail = (msg: string) => get().toast('error', msg);
  return {
    settings: null,
    agent: DEFAULT_AGENT,
    messages: [],
    server: DEFAULT_SERVER,
    gpu: null,
    workspace: null,
    git: null,
    worktrees: [],
    projects: [],
    chats: {},
    activeChat: null,
    logs: [],
    terminal: [],
    activeRun: null,
    resolvedTheme: 'light',
    ready: false,

    vaultInfo: null,
    vaultTurn: null,
    vaultExcluded: [],
    lessons: [],
    voiceStatus: null,
    memory: null,

    sidebarVisible: true,
    rightVisible: true,
    panelTab: 'changes',
    panelWidth: 480,
    drawerOpen: false,
    drawerHeight: 240,
    drawerTab: 'terminal',
    diffView: 'split',
    selectedChange: null,
    openRequest: null,
    activeFile: null,
    toasts: [],
    confirm: null,
    dialog: null,
    serverBusy: false,
    composerDraft: null,

    toast: (level, text, action) => {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts.slice(-3), { id, level, text, action }] }));
      window.setTimeout(() => get().dismissToast(id), level === 'error' ? 7000 : action ? 9000 : 4500);
    },
    dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    askConfirm: (req) => set({ confirm: req }),
    closeConfirm: () => set({ confirm: null }),
    openDialog: (d) => set({ dialog: d }),
    setResolvedTheme: (t) => set({ resolvedTheme: t }),

    setTheme: (next) => {
      set((s) => (s.settings ? { settings: { ...s.settings, theme: next } } : s));
      void guard(Promise.all([api.app.setTheme(next), api.settings.update({ theme: next })]), fail);
    },

    patchSettings: async (patch) => {
      set((s) => (s.settings ? { settings: { ...s.settings, ...patch } } : s));
      const next = await guard(api.settings.update(patch), fail);
      if (next) set({ settings: next });
    },

    toggleSidebar: () => {
      const v = !get().sidebarVisible;
      set({ sidebarVisible: v });
      void get().patchSettings({ sidebarVisible: v });
    },
    toggleRight: () => set((s) => ({ rightVisible: !s.rightVisible })),
    setPanelTab: (tab) => set({ panelTab: tab, rightVisible: true }),
    setPanelWidth: (w, persist) => {
      const width = Math.max(360, Math.min(760, Math.round(w)));
      set({ panelWidth: width });
      if (persist) void get().patchSettings({ rightPanelWidth: width });
    },
    toggleDrawer: () => {
      const v = !get().drawerOpen;
      set({ drawerOpen: v });
      void get().patchSettings({ bottomDrawerOpen: v });
    },
    setDrawerTab: (tab) => set({ drawerTab: tab }),
    showDrawerTab: (tab) => {
      set({ drawerTab: tab, drawerOpen: true });
      if (!get().settings?.bottomDrawerOpen) void get().patchSettings({ bottomDrawerOpen: true });
    },
    setDrawerHeight: (h, persist) => {
      const height = Math.max(DRAWER_MIN, Math.min(drawerMaxHeight(), Math.round(h)));
      set({ drawerHeight: height });
      if (persist) void get().patchSettings({ bottomDrawerHeight: height });
    },
    setActiveFile: (path) => set({ activeFile: path }),
    setDiffView: (v) => {
      set({ diffView: v });
      void get().patchSettings({ diffView: v });
    },
    selectChange: (path) => set({ selectedChange: path }),
    openFile: (path) => set({ openRequest: { path, n: Date.now() }, panelTab: 'editor', rightVisible: true }),
    openFileOrDiff: (path) => {
      const inChanges = get().git?.files.some((f) => f.path === path);
      if (inChanges) set({ selectedChange: path, panelTab: 'changes', rightVisible: true });
      else get().openFile(path);
    },

    refreshGit: async () => {
      try {
        const git = await api.git.status();
        set((s) => ({
          git,
          selectedChange: s.selectedChange && git.files.some((f) => f.path === s.selectedChange) ? s.selectedChange : null,
        }));
      } catch {
        /* status is polled; a transient failure is not worth a toast */
      }
    },
    refreshWorktrees: async () => {
      try {
        set({ worktrees: await api.git.listWorktrees() });
      } catch {
        set({ worktrees: [] });
      }
    },

    // ---- projects & chats (sidebar)
    refreshProjects: async () => {
      try {
        const [projects, activeChat, fresh] = await Promise.all([
          api.projects.list(),
          api.projects.getActiveChat(),
          api.settings.get().catch(() => null),
        ]);
        const collapsed = fresh?.collapsedProjects ?? get().settings?.collapsedProjects ?? [];
        const wanted = projects.filter((p) => !collapsed.some((r) => samePath(r, p.root)) || (activeChat && samePath(p.root, activeChat.projectRoot)));
        const lists = await Promise.all(
          wanted.map(async (p) => [p.root, await api.projects.listChats(p.root).catch(() => [] as ChatSummary[])] as const),
        );
        set((s) => ({
          projects,
          activeChat,
          chats: { ...s.chats, ...Object.fromEntries(lists) },
          settings:
            s.settings && fresh
              ? { ...s.settings, projects: fresh.projects, collapsedProjects: fresh.collapsedProjects, lastChat: fresh.lastChat }
              : s.settings,
        }));
      } catch {
        /* bridge without projects API: the sidebar simply stays empty */
      }
    },
    refreshChats: async (root) => {
      try {
        const list = await api.projects.listChats(root);
        set((s) => ({ chats: { ...s.chats, [root]: list } }));
      } catch {
        /* ignore */
      }
    },
    newChat: async (root) => {
      const target = root ?? activeProjectRoot(get());
      if (!target) {
        await guard(api.agent.clear(), fail);
        await syncAgent();
        return;
      }
      const active = await guard(api.projects.newChat(target), fail);
      if (active) await adoptChat(active);
    },
    openChat: async (root, chatId) => {
      const cur = get().activeChat;
      if (cur && cur.chatId === chatId && samePath(cur.projectRoot, root)) return;
      const active = await guard(api.projects.openChat(root, chatId), fail);
      if (active) await adoptChat(active);
    },
    renameChat: async (root, chatId, title) => {
      const t = title.trim();
      if (!t) return;
      set((s) => ({ chats: { ...s.chats, [root]: (s.chats[root] ?? []).map((c) => (c.id === chatId ? { ...c, title: t } : c)) } }));
      await guard(api.projects.renameChat(root, chatId, t), fail);
      void get().refreshChats(root);
    },
    deleteChat: async (root, chatId) => {
      await guard(api.projects.deleteChat(root, chatId), fail);
      await get().refreshProjects();
      await syncAgent();
    },
    setCollapsed: async (root, collapsed) => {
      set((s) => {
        if (!s.settings) return s;
        const rest = s.settings.collapsedProjects.filter((r) => !samePath(r, root));
        return { settings: { ...s.settings, collapsedProjects: collapsed ? [...rest, root] : rest } };
      });
      if (!collapsed) void get().refreshChats(root);
      await guard(api.projects.setCollapsed(root, collapsed), fail);
    },
    addProject: async () => {
      const path = await guard(api.dialog.pickFolder(), fail);
      if (!path) return;
      const info = await guard(api.projects.add(path), fail);
      if (info) {
        await get().refreshProjects();
        await syncAgent();
      }
    },
    removeProject: async (root) => {
      await guard(api.projects.remove(root), fail);
      await get().refreshProjects();
    },

    serverAction: async (kind) => {
      if (get().serverBusy) return;
      set({ serverBusy: true });
      const res = await guard(api.server[kind](), fail);
      if (res) set({ server: res });
      set({ serverBusy: false });
    },
    clearLogs: async () => {
      set({ logs: [] });
      await guard(api.server.clearLogs(), fail);
    },

    termAppend: (stream, data) =>
      set((s) => {
        const next = [...s.terminal, { key: ++termSeq, stream, data }];
        return { terminal: next.length > TERM_CAP ? next.slice(-TERM_CAP) : next };
      }),
    termClear: () => set({ terminal: [] }),
    setActiveRun: (id) => set({ activeRun: id }),

    submit: async (text) => {
      await guard(api.agent.submit(text), fail);
    },
    undoPrompt: async (messageId) => {
      const res = await guard(api.agent.undoPrompt(messageId), fail);
      if (!res) return;
      set((s) => ({ composerDraft: { text: res.text, seq: (s.composerDraft?.seq ?? 0) + 1 } }));
      await syncAgent();
      get().toast('info', 'Prompt annullato e riportato nell’editor.');
    },
    respondApproval: (id, d) => void guard(api.agent.respondApproval(id, d), fail),
    stopAgent: () => void guard(api.agent.stop(), fail),
    removeQueued: (id) => void guard(api.agent.removeQueued(id), fail),
    clearQueue: () => void guard(api.agent.clearQueue(), fail),

    // ---- vault brain
    handleVaultEvent: (e) => {
      switch (e.type) {
        case 'info':
          set({ vaultInfo: e.info });
          break;
        case 'semantic':
          set((s) => (s.vaultInfo ? { vaultInfo: { ...s.vaultInfo, semantic: e.status } } : {}));
          break;
        case 'turn':
          set({ vaultTurn: e.context });
          break;
        case 'lesson': {
          const known = get().lessons.some((l) => l.id === e.lesson.id);
          set((s) => ({ lessons: known ? s.lessons.map((l) => (l.id === e.lesson.id ? e.lesson : l)) : [e.lesson, ...s.lessons] }));
          if (!known && !e.lesson.savedPath) {
            get().toast('info', 'Nuova lezione appresa', { label: 'Salva', run: () => void get().saveLesson(e.lesson.id) });
          }
          break;
        }
        case 'lesson:saved':
          set((s) => ({ lessons: s.lessons.some((l) => l.id === e.lesson.id) ? s.lessons.map((l) => (l.id === e.lesson.id ? e.lesson : l)) : [e.lesson, ...s.lessons] }));
          break;
        case 'lesson:discarded':
          set((s) => ({ lessons: s.lessons.filter((l) => l.id !== e.id) }));
          break;
        case 'notice':
          get().toast(e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info', e.text);
          break;
      }
    },
    startLinkVault: async () => {
      const path = await guard(api.dialog.pickFolder(), fail);
      if (path) set({ dialog: { kind: 'linkVault', path } });
    },
    saveLesson: async (id) => {
      const saved = await guard(api.vault.saveLesson(id), fail);
      if (saved) set((s) => ({ lessons: s.lessons.map((l) => (l.id === id ? saved : l)) }));
    },
    discardLesson: async (id) => {
      set((s) => ({ lessons: s.lessons.filter((l) => l.id !== id) }));
      await guard(api.vault.discardLesson(id), fail);
    },
    togglePinned: async (id) => {
      const turn = get().vaultTurn;
      const cur = turn?.injections.find((i) => i.id === id)?.pinned ?? false;
      if (turn) set({ vaultTurn: { ...turn, injections: turn.injections.map((i) => (i.id === id ? { ...i, pinned: !cur } : i)) } });
      await guard(api.vault.setPinned(id, !cur), fail);
    },
    toggleExcluded: async (id) => {
      const was = get().vaultExcluded.includes(id);
      set((s) => ({ vaultExcluded: was ? s.vaultExcluded.filter((x) => x !== id) : [...s.vaultExcluded, id] }));
      await guard(api.vault.setExcluded(id, !was), fail);
    },

    refreshMemory: async () => {
      const snap = await optional(() => api.memory.getSnapshot(), null);
      if (snap) set({ memory: snap });
    },
    syncMemory: async () => {
      const snap = await guard(api.memory.sync(), fail);
      if (snap) set({ memory: snap });
    },
    addMemoryFact: async (input) => {
      const saved = await guard(api.memory.addFact(input), fail);
      if (saved) await get().refreshMemory();
    },
    deleteMemoryFact: async (id) => {
      await guard(api.memory.deleteFact(id), fail);
      await get().refreshMemory();
    },

    handleAgentEvent: (e) => {
      switch (e.type) {
        case 'state':
          set({ agent: e.state });
          break;
        case 'messages:reset':
          set({ messages: e.messages });
          break;
        case 'message:add':
          set((s) => ({
            messages: s.messages.some((m) => m.id === e.message.id)
              ? s.messages.map((m) => (m.id === e.message.id ? e.message : m))
              : [...s.messages, e.message],
          }));
          break;
        case 'message:update':
          set((s) => ({ messages: s.messages.map((m) => (m.id === e.id ? ({ ...m, ...e.patch } as UiMessage) : m)) }));
          break;
        case 'message:delta':
          set((s) => ({
            messages: s.messages.map((m) =>
              m.id === e.id && m.kind === 'assistant'
                ? { ...m, text: m.text + (e.text ?? ''), reasoning: m.reasoning + (e.reasoning ?? '') }
                : m,
            ),
          }));
          break;
        case 'stats':
          set((s) => ({ agent: { ...s.agent, tokPerSec: e.tokPerSec } }));
          break;
        case 'notice':
          get().toast(e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info', e.text);
          break;
      }
    },
  };
});

// ------------------------------------------------------------------ bootstrap (subscribe + initial load)
let readySent = false;

/** Subscribes to an optional channel; a bridge without the vault namespace must not break the app. */
function safeOn(sub: () => () => void): () => void {
  try {
    return sub();
  } catch {
    return () => undefined;
  }
}

/** Calls an API that may be missing on an older bridge; resolves to the fallback on any failure. */
async function optional<T>(call: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await call();
  } catch {
    return fallback;
  }
}

export function startApp(): () => void {
  const st = useStore;
  const get = st.getState;
  let alive = true;
  let wsTimer: number | undefined;

  const refreshWorkspaceData = () => {
    window.clearTimeout(wsTimer);
    wsTimer = window.setTimeout(() => {
      void get().refreshGit();
      void get().refreshWorktrees();
    }, 200);
  };

  let prjTimer: number | undefined;
  const unsubs = [
    safeOn(() =>
      api.projects.onChanged(() => {
        window.clearTimeout(prjTimer);
        prjTimer = window.setTimeout(() => void get().refreshProjects(), 80);
      }),
    ),
    api.agent.onEvent((e) => get().handleAgentEvent(e)),
    api.server.onStatus((server) => st.setState({ server })),
    api.server.onLog((lines) =>
      st.setState((s) => {
        const next = s.logs.concat(lines);
        return { logs: next.length > LOG_CAP ? next.slice(-LOG_CAP) : next };
      }),
    ),
    api.gpu.onStats((gpu) => st.setState({ gpu })),
    api.workspace.onChanged((workspace) => {
      st.setState({ workspace });
      refreshWorkspaceData();
    }),
    safeOn(() => api.vault.onEvent((e) => get().handleVaultEvent(e))),
    safeOn(() => api.memory.onChanged(() => void get().refreshMemory())),
    api.terminal.onData((e) => get().termAppend(e.stream, e.data)),
    api.terminal.onExit((e) => {
      const secs = (e.durationMs / 1000).toFixed(1);
      get().termAppend('system', `\n[terminato con codice ${e.code ?? '?'} · ${secs} s]\n`);
      exitedRuns.add(e.id);
      if (get().activeRun === e.id) get().setActiveRun(null);
    }),
  ];

  const load = async () => {
    const [settings, server, gpu, workspace, agent, messages, logs, vaultInfo, vaultTurn, lessons, voiceStatus, memory] = await Promise.all([
      api.settings.get().catch(() => null),
      api.server.getStatus().catch(() => null),
      api.gpu.get().catch(() => null),
      api.workspace.getActive().catch(() => null),
      api.agent.getState().catch(() => null),
      api.agent.getMessages().catch(() => [] as UiMessage[]),
      api.server.getLogs().catch(() => [] as string[]),
      optional(() => api.vault.getInfo(), null),
      optional(() => api.vault.getTurnContext(), null),
      optional(() => api.vault.listLessons(), [] as LessonDraft[]),
      optional(() => api.voice.getStatus(), null),
      optional(() => api.memory.getSnapshot(), null),
    ]);
    if (!alive) return;
    st.setState((s) => ({
      settings,
      server: server ?? s.server,
      gpu,
      workspace,
      agent: agent ?? s.agent,
      messages,
      logs,
      vaultInfo,
      vaultTurn,
      lessons,
      voiceStatus,
      memory,
      sidebarVisible: settings?.sidebarVisible ?? true,
      panelWidth: settings?.rightPanelWidth ?? 480,
      drawerOpen: settings?.bottomDrawerOpen ?? false,
      drawerHeight: settings?.bottomDrawerHeight ?? 240,
      diffView: settings?.diffView ?? 'split',
      ready: true,
    }));
    void get().refreshGit();
    void get().refreshWorktrees();
    void get().refreshProjects();
  };
  void load();

  if (!readySent) {
    readySent = true;
    api.app.rendererReady();
  }

  return () => {
    alive = false;
    window.clearTimeout(wsTimer);
    window.clearTimeout(prjTimer);
    unsubs.forEach((u) => u());
  };
}
