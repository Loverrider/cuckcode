// IPC contract between preload (window.cuck) and renderer. FROZEN CONTRACT.
// Invoke channels are named `${namespace}:${method}` (e.g. 'git:status').
// Push channels (main -> renderer) are listed in PUSH.
import type {
  AgentEvent,
  AgentState,
  AppInfo,
  ApprovalDecision,
  BeastResult,
  BeastScan,
  CommitResult,
  FileContent,
  FileDiff,
  FsEntry,
  GitStatus,
  GpuStats,
  MergeResult,
  Mode,
  ServerStatus,
  SessionInfo,
  Settings,
  TerminalData,
  TerminalExit,
  ThemeSetting,
  ThinkSetting,
  UiMessage,
  DroppedNoteInfo,
  ActiveChat,
  ChatSummary,
  ProjectInfo,
  LessonDraft,
  VaultArea,
  VaultEvent,
  VaultInfo,
  VaultNoteContent,
  VaultNoteSuggestion,
  VaultSearchHit,
  VaultTurnContext,
  VoiceStatus,
  VoiceTranscribeResult,
  MemoryCategory,
  MemoryFact,
  MemoryScope,
  MemorySearchHit,
  MemorySnapshot,
  WorkspaceInfo,
  Worktree,
} from './types';

export type Unsubscribe = () => void;

export const PUSH = {
  serverStatus: 'server:status-changed',
  serverLog: 'server:log',
  gpuStats: 'gpu:stats',
  workspaceChanged: 'workspace:changed',
  terminalData: 'terminal:data',
  terminalExit: 'terminal:exit',
  agentEvent: 'agent:event',
  vaultEvent: 'vault:event',
  projectsChanged: 'projects:changed',
  memoryChanged: 'memory:changed',
} as const;

export interface CuckApi {
  app: {
    getInfo(): Promise<AppInfo>;
    /** Fire-and-forget: renderer mounted (used by --smoke-test). */
    rendererReady(): void;
    /** Applies nativeTheme.themeSource + titlebar overlay colors and persists the setting. */
    setTheme(theme: ThemeSetting): Promise<void>;
    /** Opens the folder of a path inside the active workspace in Explorer. */
    revealPath(path: string): Promise<void>;
    /** Synchronous: absolute path of a dropped File (Electron webUtils.getPathForFile). '' if unknown. */
    getPathForFile(file: File): string;
  };
  settings: {
    get(): Promise<Settings>;
    update(patch: Partial<Settings>): Promise<Settings>;
  };
  dialog: {
    pickFolder(): Promise<string | null>;
  };
  server: {
    getStatus(): Promise<ServerStatus>;
    start(): Promise<ServerStatus>;
    stop(): Promise<ServerStatus>;
    restart(): Promise<ServerStatus>;
    getLogs(): Promise<string[]>;
    clearLogs(): Promise<void>;
    onStatus(cb: (status: ServerStatus) => void): Unsubscribe;
    /** Batched new log lines. */
    onLog(cb: (lines: string[]) => void): Unsubscribe;
  };
  gpu: {
    get(): Promise<GpuStats | null>;
    onStats(cb: (stats: GpuStats | null) => void): Unsubscribe;
  };
  workspace: {
    /** Opens a folder (git repo or plain folder) as the active workspace. */
    open(path: string): Promise<WorkspaceInfo>;
    getActive(): Promise<WorkspaceInfo | null>;
    /** relDir '' = root. Sorted dirs first; skips .git and node_modules contents. */
    listDir(relDir: string): Promise<FsEntry[]>;
    readFile(relPath: string): Promise<FileContent>;
    writeFile(relPath: string, content: string): Promise<void>;
    /** Fired after agent/editor/terminal/git changes and when the active root switches. */
    onChanged(cb: (info: WorkspaceInfo | null) => void): Unsubscribe;
  };
  git: {
    status(): Promise<GitStatus>;
    diff(path: string): Promise<FileDiff>;
    branches(): Promise<string[]>;
    /** "Accetta": git add. */
    stage(paths: string[]): Promise<void>;
    unstage(paths: string[]): Promise<void>;
    /** Commits staged changes; with all=true stages everything first. */
    commit(message: string, opts?: { all?: boolean }): Promise<CommitResult>;
    /** Reverts tracked files / deletes untracked files. */
    discard(paths: string[]): Promise<void>;
    discardAll(): Promise<void>;
    listWorktrees(): Promise<Worktree[]>;
    /** Creates <repo>.worktrees/<slug> on new branch cuck/<slug> and switches to it. */
    createWorktree(opts: { name: string; baseRef?: string }): Promise<Worktree>;
    switchWorktree(path: string): Promise<WorkspaceInfo>;
    removeWorktree(path: string, opts: { deleteBranch: boolean }): Promise<void>;
    /** Commits pending worktree changes (if commitMessage given), merges its branch into the main worktree's current branch. */
    mergeWorktree(path: string, opts: { commitMessage?: string; removeAfter?: boolean }): Promise<MergeResult>;
  };
  terminal: {
    run(command: string): Promise<{ id: string }>;
    kill(id: string): Promise<void>;
    onData(cb: (e: TerminalData) => void): Unsubscribe;
    onExit(cb: (e: TerminalExit) => void): Unsubscribe;
  };
  agent: {
    getState(): Promise<AgentState>;
    getMessages(): Promise<UiMessage[]>;
    /** Raw composer input; slash commands are parsed in main. */
    submit(text: string): Promise<void>;
    setMode(mode: Mode): Promise<void>;
    setThink(think: ThinkSetting): Promise<void>;
    setAutoApprove(on: boolean): Promise<void>;
    respondApproval(messageId: string, decision: ApprovalDecision): Promise<void>;
    stop(): Promise<void>;
    removeQueued(id: string): Promise<void>;
    clearQueue(): Promise<void>;
    /** Same as /approve: leaves plan mode and executes lastPlan in code mode. */
    approvePlan(): Promise<void>;
    compact(): Promise<void>;
    clear(): Promise<void>;
    /** Rewinds the conversation to right before the given user message and returns its original text for editing. */
    undoPrompt(messageId: string): Promise<{ text: string }>;
    save(name?: string): Promise<SessionInfo>;
    resume(name?: string): Promise<void>;
    listSessions(): Promise<SessionInfo[]>;
    onEvent(cb: (e: AgentEvent) => void): Unsubscribe;
  };
  /** Sidebar model: projects (folders) with their auto-saved chats. */
  projects: {
    list(): Promise<ProjectInfo[]>;
    /** Adds a folder as project (or reuses it), makes it the active workspace and opens a new empty chat. */
    add(path: string): Promise<ProjectInfo>;
    /** Removes the project from the sidebar only: files and saved chats on disk are untouched. */
    remove(root: string): Promise<void>;
    listChats(root: string): Promise<ChatSummary[]>;
    getActiveChat(): Promise<ActiveChat | null>;
    /** New empty chat in root (switches workspace if needed). Written to disk only after the first message. */
    newChat(root: string): Promise<ActiveChat>;
    /** Loads a saved chat (switches workspace if needed). Rejected while the agent is running. */
    openChat(root: string, chatId: string): Promise<ActiveChat>;
    renameChat(root: string, chatId: string, title: string): Promise<void>;
    /** Deletes the saved chat file; if it is the active chat a new empty chat is opened. */
    deleteChat(root: string, chatId: string): Promise<void>;
    setCollapsed(root: string, collapsed: boolean): Promise<void>;
    /** Projects or chat lists changed (auto-save, new, rename, delete, active chat switch). */
    onChanged(cb: () => void): Unsubscribe;
  };
  vault: {
    getInfo(): Promise<VaultInfo>;
    /** Links a vault folder globally or as the dedicated vault of the active project. */
    link(path: string, scope: 'global' | 'project'): Promise<VaultInfo>;
    /** Removes the manual per-project link (dedicated vaults declared in CLAUDE.md/AGENTS.md/GEMINI.md still apply). */
    unlinkProject(): Promise<VaultInfo>;
    reindex(): Promise<VaultInfo>;
    search(query: string, area?: VaultArea): Promise<VaultSearchHit[]>;
    /** [[ autocomplete: notes whose title matches the prefix (fuzzy), max 8. */
    suggest(prefix: string): Promise<VaultNoteSuggestion[]>;
    /** Read-only preview; path relative to the vault. */
    readNote(path: string, heading?: string): Promise<VaultNoteContent>;
    getTurnContext(): Promise<VaultTurnContext | null>;
    /** Opens a note of the ACTIVE vault in Obsidian (obsidian://open). Vault-relative or absolute path; only existing .md/.canvas inside the vault. */
    openInObsidian(path: string): Promise<void>;
    /** id = VaultInjection.id or a note path. Pinned notes are always injected (within budget). */
    setPinned(id: string, pinned: boolean): Promise<void>;
    /** Excluded notes are never injected for the rest of the session. */
    setExcluded(id: string, excluded: boolean): Promise<void>;
    listLessons(): Promise<LessonDraft[]>;
    /** Writes the draft under <vault>/_cuckCoDe/<category>/ (never elsewhere). */
    saveLesson(id: string): Promise<LessonDraft>;
    discardLesson(id: string): Promise<void>;
    /** Inspects a dropped .md/.canvas before starting a goal from it. */
    inspectNote(filePath: string): Promise<DroppedNoteInfo>;
    /** Starts /goal from a note: content + 1-hop [[wikilinks]] as spec, "- [ ]" items as todos; ticks them live if tickInNote. */
    goalFromNote(filePath: string, opts: { tickInNote: boolean }): Promise<void>;
    onEvent(cb: (e: VaultEvent) => void): Unsubscribe;
  };
  voice: {
    getStatus(): Promise<VoiceStatus>;
    transcribe(wavBase64: string, opts?: { lang?: 'it' | 'en' | 'auto'; correct?: boolean }): Promise<VoiceTranscribeResult>;
  };
  /** Beast mode: closes unneeded apps to free RAM/VRAM. Main-side safety guard decides what can ever be closed. */
  beast: {
    /** Lists the user's running apps (grouped), pre-selected by the local AI (or rules). Read-only. */
    scan(): Promise<BeastScan>;
    /** Closes the apps of the given scan keys. Re-validated against a fresh process list and the safety guard. */
    kill(scanId: string, keys: string[]): Promise<BeastResult>;
    /** Aborts an in-flight AI selection. */
    cancel(): Promise<void>;
  };
  memory: {
    getSnapshot(): Promise<MemorySnapshot>;
    search(query: string, projectRoot?: string | null): Promise<MemorySearchHit[]>;
    addFact(input: { category: MemoryCategory; text: string; scope?: MemoryScope; projectRoot?: string | null }): Promise<MemoryFact>;
    deleteFact(id: string): Promise<void>;
    sync(): Promise<MemorySnapshot>;
    onChanged(cb: () => void): Unsubscribe;
  };
}

declare global {
  interface Window {
    cuck?: CuckApi;
  }
}
