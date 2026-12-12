// Domain types shared by main, preload and renderer. FROZEN CONTRACT:
// backend may add optional fields only; renderer must not edit this file.

export type Mode = 'code' | 'goal' | 'no-question' | 'plan' | 'ask' | 'review' | 'debug' | 'grill' | 'boost';
export type ThinkSetting = 'auto' | 'on' | 'off';
export type ThemeSetting = 'system' | 'light' | 'dark';
export type DiffViewMode = 'inline' | 'split';

export type ModelQuant = 'auto' | 'IQ2_S' | 'IQ3_XXS';
export type ReasoningEffort = 'high' | 'xhigh';

export interface Settings {
  theme: ThemeSetting;
  /** Folder containing start-server.ps1. '' = auto-detect. */
  qwenRoot: string;
  /** Must be a loopback URL (127.0.0.1 / localhost / [::1]). */
  serverUrl: string;
  /** Relative to qwenRoot. */
  startScript: string;
  recentWorkspaces: string[];
  lastWorkspace: string | null;
  thinkDefault: ThinkSetting;
  goalMaxCycles: number;
  goalUseWorktree: boolean;
  goalAutoApprove: boolean;
  /** A plain message that asks for work (modifica, crea, correggi...) starts as /goal; questions stay normal answers (default true, no UI toggle). */
  autoGoal: boolean;
  /** Run the isolated read-only Fresh-Eyes Auditor before /goal accepts GOAL_COMPLETE (default true). */
  goalFreshEyesAudit: boolean;
  /** Night shift: unattended /goal survives transient failures (server restart + retry, loop recovery) instead of stopping. */
  goalAutoRecover: boolean;
  /** Night shift: commit a checkpoint on a dedicated `cuck/goal-*` branch after every completed checklist item (git repos with a clean tree only). */
  goalCheckpointCommits: boolean;
  /** Night shift: minutes before a /goal deadline when the agent switches to wrap-up (finish, verify, report). 10–120. */
  goalWrapUpMinutes: number;
  // ---- Model (Qwen4-35B-A3B on llama-server)
  /** Quant passed to start-server.ps1 (-Quant). 'auto' = IQ3_XXS when its GGUF exists, else IQ2_S. */
  modelQuant: ModelQuant;
  /** Context passed to start-server.ps1 (-CtxSize). 8192–262144. */
  serverCtxSize: number;
  /** Qwen4 chat-template reasoning effort for thinking steps (kept constant per conversation for KV-cache reuse). */
  reasoningEffort: ReasoningEffort;
  /** 0.5–0.9 fraction of n_ctx that triggers auto-compaction. */
  compactThreshold: number;
  commandTimeoutSec: number;
  diffView: DiffViewMode;
  sidebarVisible: boolean;
  rightPanelWidth: number;
  /** Bottom drawer (Terminale / Log) under center + right columns. */
  bottomDrawerOpen: boolean;
  bottomDrawerHeight: number;
  // ---- Vault Brain
  vaultEnabled: boolean;
  /** Global vault folder. Default: the CUCK_DEFAULT_VAULT env var when it is an existing folder, else ''. */
  vaultPath: string;
  /** Per-project dedicated vault overrides: workspace mainWorktree path -> vault folder. */
  vaultByProject: Record<string, string>;
  /** Save lesson drafts to <vault>/_cuckCoDe/ without the 1-click confirmation. */
  vaultAutoSaveLessons: boolean;
  /** Compaction archives turns to _cuckCoDe/Sessions and keeps a ~300-token index in context. */
  vaultLosslessCompact: boolean;
  /** Opt-in (default false): run <global vault>/**\/vault-context.cjs brief <area> (child process, 3 s timeout) for curated hard rules. Only an approved global vault is ever executed. */
  vaultUseContextScript: boolean;
  /** Realpaths of global vaults whose vault-context.cjs the user approved. Main-process managed: enabling vaultUseContextScript approves the current vaultPath. */
  vaultContextScriptApproved: string[];
  /** Hard cap of injected vault tokens per turn across the 3 channels (1800–2400). */
  vaultBudgetTokens: number;
  /** Opt-in (default false): hybrid retrieval = BM25 + local CPU embeddings fused with RRF. Off or unavailable = plain BM25. */
  vaultSemantic: boolean;
  /** GGUF file name inside <qwenRoot>/models/embed/ (basename only; must be a known profile). */
  vaultEmbedModel: string;
  // ---- Projects & chats (sidebar)
  /** Project roots shown in the sidebar, in order (main worktree paths). */
  projects: string[];
  /** Projects collapsed in the sidebar. */
  collapsedProjects: string[];
  /** Chat reopened at startup. */
  lastChat: { projectRoot: string; chatId: string } | null;
}

// ---------------------------------------------------------------- projects / chats
export interface ProjectInfo {
  /** Main worktree path (chats belong to the project, not to a linked worktree). */
  root: string;
  name: string;
  isGit: boolean;
  chatCount: number;
  lastActivity: number | null;
  /** Folder no longer exists on disk (kept in the list until removed). */
  missing: boolean;
}

export interface ChatSummary {
  id: string;
  projectRoot: string;
  /** First user message (slash command and [[ ]] stripped, ≤ 60 chars) or "Nuova chat". */
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface ActiveChat {
  projectRoot: string;
  chatId: string;
  /** false until the first message: empty chats are not written to disk. */
  persisted: boolean;
}

export interface AppInfo {
  version: string;
  electron: string;
  platform: string;
  qwenRoot: string | null;
  startScriptPath: string | null;
  userData: string;
  portable: boolean;
  /** true only for the renderer's browser mock. */
  isMock?: boolean;
}

// ---------------------------------------------------------------- server / gpu
export type ServerState = 'offline' | 'starting' | 'loading' | 'online' | 'stopping' | 'error';

export interface ServerStatus {
  state: ServerState;
  /** true when cuckCoDe spawned the process itself. */
  managed: boolean;
  pid: number | null;
  baseUrl: string;
  model: string | null;
  nCtx: number | null;
  lastError: string | null;
  /** epoch ms of the last state change */
  since: number;
}

export interface GpuStats {
  name: string;
  memUsedMiB: number;
  memTotalMiB: number;
  utilPct: number;
  tempC: number | null;
  ts: number;
}

// ---------------------------------------------------------------- workspace / fs
export interface WorkspaceInfo {
  /** Active root the agent, editor and terminal operate in (repo root or worktree path). */
  root: string;
  name: string;
  isGit: boolean;
  /** Path of the main worktree (the original repository checkout). */
  mainWorktree: string | null;
  branch: string | null;
  /** true when root is a linked worktree (not the main checkout). */
  isWorktree: boolean;
  head: string | null;
}

export interface FsEntry {
  name: string;
  /** Relative to the active root, forward slashes. */
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  binary: boolean;
  truncated: boolean;
}

// ---------------------------------------------------------------- git
export type GitChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

export interface GitFileChange {
  path: string;
  oldPath?: string;
  kind: GitChangeKind;
  staged: boolean;
  unstaged: boolean;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface GitStatus {
  isGit: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
  totalAdded: number;
  totalDeleted: number;
}

export type DiffLineType = 'context' | 'add' | 'del';

export interface DiffLine {
  type: DiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  kind: GitChangeKind;
  binary: boolean;
  hunks: DiffHunk[];
  added: number;
  deleted: number;
  /** true when the diff exceeded the size cap and hunks were omitted. */
  tooLarge: boolean;
}

export interface Worktree {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
  isActive: boolean;
  locked: boolean;
  prunable: boolean;
  /** Created by cuckCoDe (branch prefix cuck/). */
  managedByCuck: boolean;
}

export interface CommitResult {
  hash: string;
  summary: string;
}

export interface MergeResult {
  ok: boolean;
  mergedBranch: string;
  into: string;
  commit: string | null;
  conflicts: string[];
  message: string;
}

// ---------------------------------------------------------------- terminal
export interface TerminalData {
  id: string;
  stream: 'stdout' | 'stderr' | 'system';
  data: string;
}

export interface TerminalExit {
  id: string;
  code: number | null;
  durationMs: number;
}

// ---------------------------------------------------------------- agent
export type TodoStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
}

export type ToolStatus = 'pending_approval' | 'running' | 'done' | 'error' | 'rejected' | 'blocked';
export type ApprovalDecision = 'approve' | 'reject' | 'approve_session';

export interface UserMessage {
  id: string;
  kind: 'user';
  ts: number;
  text: string;
  mode: Mode;
}

export interface AssistantMessage {
  id: string;
  kind: 'assistant';
  ts: number;
  text: string;
  reasoning: string;
  streaming: boolean;
  /** Thinking was enabled for this generation. */
  thinking: boolean;
  tokPerSec: number | null;
}

export interface ToolMessage {
  id: string;
  kind: 'tool';
  ts: number;
  tool: string;
  /** Short human summary, e.g. "edit_file src/app.ts" or "run_command npm test". */
  title: string;
  args: Record<string, unknown>;
  status: ToolStatus;
  /** Output preview (already truncated for display). */
  output: string;
  durationMs: number | null;
  mutating: boolean;
  /** Relative file path the tool touched, when applicable. */
  filePath: string | null;
  /** Inline diff for edit_file / write_file (computed in main, capped at ~200 lines). */
  diff?: ToolDiff | null;
}

export interface ToolDiff {
  hunks: DiffHunk[];
  added: number;
  deleted: number;
  truncated: boolean;
}

export interface SystemMessage {
  id: string;
  kind: 'system';
  ts: number;
  text: string;
  level: 'info' | 'warn' | 'error';
  /** Vault-relative path of a note this message is about (plan / goal note): the UI offers "Apri in Obsidian". */
  notePath?: string;
}

export type UiMessage = UserMessage | AssistantMessage | ToolMessage | SystemMessage;
export type MessagePatch =
  | Partial<UserMessage>
  | Partial<AssistantMessage>
  | Partial<ToolMessage>
  | Partial<SystemMessage>;

export type GoalPhase = 'working' | 'audit' | 'done' | 'blocked' | 'stopped' | 'max_cycles';

export interface GoalState {
  text: string;
  cycle: number;
  maxCycles: number;
  phase: GoalPhase;
  worktreePath: string | null;
  startedAt: number;
  /** Night shift: epoch ms by which the goal must be wrapped up and reported (null = no deadline). */
  deadline?: number | null;
  /** Night shift: recoveries performed (server restarts, loop recoveries) during this goal. */
  recoveries?: number;
  /** Night shift: checkpoint branch (`cuck/goal-*`) holding one commit per completed checklist item. */
  checkpointBranch?: string | null;
  /** Night shift: final report written at the end of the goal (workspace-relative path). */
  reportPath?: string | null;
}

export interface ContextUsage {
  used: number;
  max: number;
  /** 0–100 */
  pct: number;
  compactions: number;
  /** Auto-compaction threshold as a fraction (e.g. 0.72). */
  threshold?: number;
  /** Estimated tokens per part of the next request. */
  breakdown?: { system: number; vault: number; history: number; tools: number };
}

export type AgentPhase = 'idle' | 'thinking' | 'generating' | 'tool' | 'awaiting_approval' | 'compacting';

export interface QueuedMessage {
  id: string;
  text: string;
  ts: number;
}

export interface AgentState {
  mode: Mode;
  think: ThinkSetting;
  /** Effective thinking for the current/next generation. */
  thinkActive: boolean;
  autoApprove: boolean;
  /** User clicked "Auto-approva sessione" on an approval card. */
  sessionApproved: boolean;
  running: boolean;
  phase: AgentPhase;
  goal: GoalState | null;
  todos: TodoItem[];
  context: ContextUsage;
  /** Last plan produced in plan mode (markdown). */
  lastPlan: string | null;
  /** true when a plan is ready and /approve is available. */
  planReady: boolean;
  /** Vault-relative path of the note the plan was saved to (`_cuckCoDe/Plans/...`); missing/null = no note. */
  planNotePath?: string | null;
  /** sha256 of the plan note content last written by the app: /approve compares it to detect edits made in Obsidian. */
  planNoteHash?: string | null;
  sessionName: string | null;
  tokPerSec: number | null;
  /** One-shot command running now (goal/plan/ask/review/debug/grill); null = default coding. */
  activeCommand?: Mode | null;
  chatId?: string | null;
  /** Pending messages waiting to run FIFO after the current turn completes. */
  queue?: QueuedMessage[];
}

export interface SessionInfo {
  name: string;
  savedAt: number;
  workspace: string;
  mode: Mode;
  messageCount: number;
}

// ---------------------------------------------------------------- vault brain
export type VaultArea = 'web' | 'codice' | 'agenti' | 'ai' | 'sicurezza' | 'giochi' | 'altro';
export type VaultChannel = 'quality' | 'errors' | 'spec';
export type LessonCategory = 'Fixes' | 'Decisions' | 'Sessions';

/** State of the optional semantic (embedding) search; mirrors the Vault panel status line. */
export interface VaultSemanticStatus {
  state: 'off' | 'starting' | 'indexing' | 'ready' | 'unavailable';
  /** indexing: sections embedded so far / to embed. */
  done?: number;
  total?: number;
  /** ready: sections in the vector store. */
  sections?: number;
  /** Embedding model file name. */
  model?: string;
  /** unavailable: why. */
  reason?: string;
}

export interface VaultInfo {
  /** Active vault folder (dedicated takes exclusive precedence over global). */
  path: string | null;
  source: 'dedicated' | 'global' | 'none';
  /** File that declared the dedicated vault (e.g. 'CLAUDE.md'), or 'impostazioni' for a manual per-project link. */
  dedicatedFrom: string | null;
  noteCount: number;
  sectionCount: number;
  linkCount: number;
  indexedAt: number | null;
  indexMs: number | null;
  watching: boolean;
  /** <vault>/_cuckCoDe/ can be created/written. */
  writable: boolean;
  hasContextScript: boolean;
  error: string | null;
  semantic: VaultSemanticStatus;
}

export interface VaultInjection {
  /** "path#heading" or "path". */
  id: string;
  /** Relative to the vault root, forward slashes. */
  path: string;
  title: string;
  heading: string | null;
  channel: VaultChannel;
  tokens: number;
  pinned: boolean;
  /** Short Italian reason, e.g. "BM25 + link da MOC", "[[wikilink]] nel prompt", "errore simile risolto". */
  reason: string;
}

export interface VaultTurnContext {
  turnId: string;
  areas: VaultArea[];
  totalTokens: number;
  budget: number;
  injections: VaultInjection[];
  errorMatches: number;
  /** ms spent ranking + assembling. */
  ms: number;
}

export interface VaultSearchHit {
  path: string;
  title: string;
  heading: string | null;
  snippet: string;
  score: number;
  area: VaultArea;
}

export interface VaultNoteSuggestion {
  title: string;
  path: string;
  area: VaultArea;
}

export interface VaultNoteContent {
  path: string;
  title: string;
  content: string;
  truncated: boolean;
  /** Frontmatter says the note was proposed by the model and is NOT verified (type: proposal / fonte: modello). */
  unverified?: boolean;
}

export interface DroppedNoteInfo {
  filePath: string;
  title: string;
  kind: 'md' | 'canvas';
  /** Unchecked + checked "- [ ]" items found. */
  checklistItems: number;
  /** Inside the active vault (and outside _cuckCoDe/): ticking modifies a manual note -> UI default OFF. */
  insideVault: boolean;
  linkedNotes: number;
}

export interface LessonDraft {
  id: string;
  category: LessonCategory;
  title: string;
  /** Full markdown including YAML frontmatter. */
  content: string;
  links: string[];
  createdAt: number;
  source: 'error-fixed' | 'goal-complete' | 'model-proposal' | 'compaction';
  /** Relative path inside the vault once saved, else null. */
  savedPath: string | null;
}

export type VaultEvent =
  | { type: 'info'; info: VaultInfo }
  | { type: 'semantic'; status: VaultSemanticStatus }
  | { type: 'turn'; context: VaultTurnContext }
  | { type: 'lesson'; lesson: LessonDraft }
  | { type: 'lesson:saved'; lesson: LessonDraft }
  | { type: 'lesson:discarded'; id: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string };

export type AgentEvent =
  | { type: 'state'; state: AgentState }
  | { type: 'messages:reset'; messages: UiMessage[] }
  | { type: 'message:add'; message: UiMessage }
  | { type: 'message:update'; id: string; patch: MessagePatch }
  | { type: 'message:delta'; id: string; text?: string; reasoning?: string }
  | { type: 'stats'; tokPerSec: number; completionTokens: number; promptTokens: number | null }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string };

// ---------------------------------------------------------------- voice dictation (offline Whisper + Qwen4 correction)
export interface VoiceStatus {
  available: boolean;
  enginePath: string | null;
  modelPath: string | null;
  modelName: string | null;
  reason: string | null;
}

export interface VoiceTranscribeResult {
  rawText: string;
  text: string;
  corrected: boolean;
  durationMs: number;
}

// ---------------------------------------------------------------- persistent memory (JSON + Vault mirror)
export type MemoryScope = 'global' | 'project';
/** Trust label of a memory fact: written/confirmed by the user, produced by a verified flow (fix verified / audited goal), or written by the model. */
export type MemorySource = 'user' | 'verified' | 'model';
export type MemoryCategory = 'preference' | 'decision' | 'architecture' | 'convention' | 'fact' | 'fix';

export interface MemoryFact {
  id: string;
  scope: MemoryScope;
  projectRoot: string | null;
  category: MemoryCategory;
  text: string;
  sourceChatId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Optional normalized error hash (for fix facts, enables O(1) lookup without Vault). */
  errorKey?: string;
  /** Optional normalized error signature text (for Jaccard matching across sessions). */
  errorSignature?: string;
  /** Optional relative file paths tied to this memory (boosts recall when editing those files). */
  files?: string[];
  /** Number of times this memory was recalled/reinforced. */
  hitCount?: number;
  /** Timestamp of the last recall/reinforcement. */
  lastUsedAt?: number;
  /** High-priority memory kept at the top of project/global recall. */
  pinned?: boolean;
  /** Trust label: who vouches for this fact (user > verified > model). Absent only on legacy files before migration. */
  source?: MemorySource;
  /** Set when the fact is known to be stale: it is never injected into prompts. */
  superseded?: { reason: 'missing-files' | 'user'; at: number };
}

export interface MemoryProjectEntry {
  root: string;
  name: string;
  stack: string[];
  summary: string;
  keyFiles: string[];
  chatCount: number;
  lastActiveAt: number;
  /** Vault notes (vault-relative paths, never under _cuckCoDe/) used in this project -> use count (top 40 kept). */
  vaultNotes?: Record<string, number>;
  /** Test/build commands that passed in a verified goal or fix, newest first (max 6): the hub's "Come si verifica". */
  verifiedCommands?: Array<{ command: string; at: number }>;
}

export interface MemoryChatEntry {
  chatId: string;
  projectRoot: string;
  projectName: string;
  title: string;
  summary: string;
  filesTouched: string[];
  /** Files actually modified (write_file/edit_file), distinct from read-only inspections. */
  filesModified?: string[];
  /** Deduplicated failed commands/errors seen in that chat so future chats avoid dead ends. */
  failedAttempts?: string[];
  /** Successful build/test commands observed in that chat. */
  verifiedCommands?: string[];
  /** Completed checklist titles in that chat. */
  completedTodos?: string[];
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface MemorySnapshot {
  filePath: string;
  vaultMirrorPath: string | null;
  updatedAt: number;
  facts: MemoryFact[];
  projects: MemoryProjectEntry[];
  chats: MemoryChatEntry[];
}

export interface MemorySearchHit {
  kind: 'fact' | 'project' | 'chat';
  id: string;
  title: string;
  text: string;
  projectRoot: string | null;
  chatId?: string | null;
  category?: MemoryCategory;
  updatedAt: number;
  score: number;
}

// ---------------------------------------------------------------- Beast mode (free RAM/VRAM for the local model)
export interface BeastGroup {
  /** Stable short id inside one scan (g1..gN, RAM-descending). */
  key: string;
  /** Display name: executable name without .exe. */
  name: string;
  exePath: string;
  processCount: number;
  ramBytes: number;
  windowTitle?: string;
  verdict: 'close' | 'keep';
  reason?: string;
}

export interface BeastScan {
  scanId: string;
  /** Who produced the verdicts: the local AI or the deterministic rules. */
  source: 'ai' | 'rules';
  note?: string;
  groups: BeastGroup[];
  /** Processes excluded by the safety guard (never listed). */
  protectedCount: number;
  totalRamBytes: number;
  freeRamBytes: number;
}

export interface BeastResult {
  closedApps: number;
  closedProcesses: number;
  failed: { name: string; reason: string }[];
  freedEstimateBytes: number;
  freeRamBytes: number;
}
