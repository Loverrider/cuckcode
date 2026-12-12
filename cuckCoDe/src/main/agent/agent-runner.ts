// AgentRunner: conversation state, tool loop, approvals, compaction, /goal loop, sessions (no electron).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modeFromSlash, modeMeta, parseSlash, RETIRED_COMMANDS, SLASH_COMMANDS } from '../../shared/modes';
import type {
  ActiveChat,
  AgentEvent,
  AgentState,
  ApprovalDecision,
  AssistantMessage,
  GoalPhase,
  GoalState,
  Mode,
  QueuedMessage,
  SessionInfo,
  Settings,
  SystemMessage,
  ThinkSetting,
  TodoItem,
  ToolMessage,
  UiMessage,
} from '../../shared/types';
import { ChatStore, deriveTitle, newChatId, repairDanglingToolCalls, sanitizeHistoryForNextUser, cleanTitle, type ChatFile } from '../services/chat-store';
import type { GitService } from '../services/git-service';
import { slugify } from '../services/git-service';
import type { MemoryService } from '../services/memory-service';
import { SessionStore } from '../services/session-store';
import { detectStackTerms, stackFromFiles } from '../vault/areas';
import { FailureTracker, normalizeErrorLine, type FixedEvent } from '../vault/error-memory';
import type { GoalNoteSpec, VaultService } from '../vault/vault-service';
import { buildDecisionDraft, buildFixDraft, buildFixSummaryRequest, fallbackFixSummary, parseFixSummary } from '../vault/writeback';
import { contentHash } from '../vault/memory-notes';
import { diffVaultContext } from '../vault/injector';
import {
  buildGoalNote,
  buildPlanNote,
  extractPlanSection,
  goalNoteBase,
  planLinksIn,
  planNoteBase,
  planTitleFrom,
  renderPlanOutcome,
  setPlanOutcome,
  setPlanState,
  type PlanState,
} from '../vault/work-notes';
import { findMissingPlanPaths } from './plan-paths';
import type { ChatMessage, WireToolCall } from './chat-types';
import {
  buildSummaryRequest,
  calibrationFrom,
  CHARS_PER_TOKEN,
  dropOldestUntil,
  estimateTokens,
  splitForSummary,
  trimOldToolOutputs,
  truncateMiddle,
} from './context';
import { streamChat, LlmConnectionError } from './llm-client';
import { ARCHIVE_REFS_MAX, buildStateMessage, buildTaskStateBlock, isStateMessage, modelSummaryOf, sanitizeArchiveRefs, type ArchiveRef } from './task-state';
import {
  APPROVE_PROMPT,
  GOAL_BLOCKED,
  GOAL_COMPLETE,
  GOAL_REF,
  buildGoalAuditPrompt,
  buildGoalContinuePrompt,
  buildGoalRecoveryPrompt,
  buildGoalBlockedChallengePrompt,
  buildGoalStartPrompt,
  buildGoalWrapUpPrompt,
  buildInitPrompt,
  buildReviewPrompt,
  buildSystemPrompt,
  buildVerificationGatePrompt,
  renderProjectMemoryBlock,
  stripGoalMarkers,
} from './prompts';
import { loadProjectMemory, normalizeProjectMemory, type ProjectMemory } from './project-memory';
import {
  classifyTurnFailure,
  GoalProgressWatch,
  HARD_STOP_GRACE_MS,
  hardStopDue,
  parseGoalArgs,
  RecoveryBudget,
  wrapUpDue,
  type GoalProgress,
  type TurnFailureKind,
} from './goal-guard';
import { buildGoalReport, ensureReportsExcluded, writeGoalReport, writeGoalProgressReport, removeGoalProgressReport, formatDuration, stripLeadingCd, type GoalReportCheckpoint } from './goal-report';
import { DEFAULT_NCTX } from './sampling';
import { REASONING_CAP_CHARS, type LoopChannel, type LoopReason } from './stream-loop-guard';
import { isAllowlistedBuildCommand, isLoopbackUrl, isReadOnlyCommand, wrapUntrusted } from './security';
import { decideStepThinking, splitThink, type ThinkInput } from './thinking';
import { normalizeToolCalls, toWireToolCall, type ParsedToolCall } from './tool-parser';
import { formatExplorerResult, runExplorer } from './explorer';
import {
  AUDITOR_MAX_ROUNDS,
  buildAuditFixPrompt,
  buildStubGatePrompt,
  buildSymbolIndex,
  formatAuditResult,
  formatStubHits,
  runFreshEyesAudit,
  scanForStubs,
  type AuditCommandRecord,
  type AuditorResult,
  type StubHit,
} from './auditor';
import { lineDiff } from '../vault/line-diff';
import {
  buildCreateTodoNudge,
  buildResumeContext,
  buildStaleTodoNudge,
  buildTodoSyncGatePrompt,
  isContinueMessage,
  todoStats,
} from './todo-state';
import { classifyUserMessage } from './intent';
import { extractExplicitUserRules, SessionWorkingMemory } from './working-memory';
import {
  coerceArgs,
  describeCall,
  executeTool,
  getToolSchemas,
  isKnownTool,
  isMutatingCall,
  MEMORY_TOOLS,
  toolNames,
  VAULT_TOOLS,
  type ToolResult,
} from './tools';

export interface AgentRunnerOptions {
  /** Vault Brain (optional). Without it the agent behaves exactly as before. */
  vault?: VaultService;
  /** Persistent cross-project/cross-chat memory (optional). */
  memory?: MemoryService;
  getRoot(): string | null;
  getSettings(): Settings;
  emit(e: AgentEvent): void;
  onWorkspaceChanged(): void;
  serverUrl(): string;
  getNCtx(): number | null;
  sessionsDir: string;
  git: GitService;
  getModelAlias?(): string | null;
  /** Auto-saved chats. Default: a ChatStore over `chatsDir` (or <sessionsDir>/../chats). */
  chats?: ChatStore;
  chatsDir?: string;
  /** Project key (main worktree ?? root) the active chat belongs to. Default: getRoot(). */
  getProjectRoot?(): string | null;
  /** The active chat was written to disk (title / updatedAt may have changed). */
  onChatChanged?(): void;
  /** Optional override for run_command idle/no-output watchdog in ms (deterministic tests). */
  commandIdleTimeoutMs?: number;
  /**
   * Night shift: brings llama-server back online (restart + wait for /health) and resolves true when it is ready.
   * Without it, /goal only probes `serverUrl()/health` between retries.
   */
  ensureServerOnline?(timeoutMs: number): Promise<boolean>;
  /** Night shift: override of the waits between server probes during an outage (deterministic tests). */
  goalBackoffMs?: readonly number[];
}

const MAX_JSON_RETRIES = 2;
/** Max time `ensureServerOnline` gets to restart llama-server and load the model. */
const SERVER_ONLINE_TIMEOUT_MS = 180_000;
const SERVER_PROBE_TIMEOUT_MS = 3_000;
const TOOL_PREVIEW_CHARS = 4000;
/** Files larger than this are not snapshotted before the first edit (stub baseline / auditor diff). */
const BASELINE_MAX_BYTES = 1_500_000;
/** Real run_command outcomes kept for the Fresh-Eyes Auditor. */
const AUDIT_COMMANDS_KEPT = 6;
const AUDIT_DIFF_MAX_FILES = 12;
const MAX_STUB_NUDGES = 2;
/** /goal compacts a bit earlier: IQ2_S attention degrades past ~65–70% of the window on long autonomous runs. */
const GOAL_COMPACT_THRESHOLD_CAP = 0.62;
/** A compaction must bring the context this far below the threshold (KV-cache friendly: rare, large compactions). */
const COMPACT_HYSTERESIS = 0.15;
const COMPACT_LOW_WATER_MIN = 0.3;
/** Reasoning kept in the history between tool rounds (head + tail of the hypothesis); the UI keeps the full text. */
const KEPT_REASONING_MAX_CHARS = 2400;
const TAIL_MESSAGES = 6;
const SAVE_DEBOUNCE_MS = 400;
const BUSY_TEXT = 'L’agente è occupato: attendi la fine del turno oppure usa /stop.';
export const AUTO_GOAL_NOTICE = 'Avviato come /goal (compito rilevato). Per una risposta semplice usa /ask.';

/** What distinguishes a goal started from a plain message, a resume or /approve from a typed `/goal`. */
interface GoalStartExtra {
  /** What the user sees as their message instead of `/goal <text>`. */
  displayText?: string;
  /** First-cycle prompt instead of the standard goal start prompt. */
  startPrompt?: string;
  /** Resume an unfinished goal: the first cycle continues the existing checklist. */
  resume?: boolean;
  /** Info notice shown after the first turn. */
  notice?: string;
  /** Runs when the goal has ended (before its report): `touchedAtStart` = files touched before the goal began. */
  onEnd?: (phase: GoalPhase, touchedAtStart: ReadonlyMap<string, { added: number; deleted: number }>) => Promise<void>;
}
export const SWITCH_BLOCKED_TEXT = "Ferma l'agente prima di cambiare chat.";
/** /report shows at most this many characters of the report in chat. */
const REPORT_SHOW_MAX_CHARS = 20_000;
const DEFAULT_GRILL_PROMPT = 'Intervistami sui requisiti di questo progetto prima di scrivere codice.';
const CODE_FILE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|ps1|psm1|bat|cmd|sh|cs|rs|go|java|kt|c|cpp|h|hpp|lua|luau|html?|css|scss|sass|vue|svelte|sql|rb|php|swift|json)$/i;
const ANTI_SIMPLIFY_ERROR_HINT =
  '[ERRORE ESECUZIONE — NON SEMPLIFICARE: diagnostica la causa radice di questo errore, correggi il codice/comando reale (usa vault_search o web_search se serve) e ritesta fino a ExitCode 0. Vietato ripiegare su una soluzione peggiore o rimuovere funzionalità.]';
const ANTI_SIMPLIFY_PRE_EDIT_HINT =
  '[ERRORE ESECUZIONE — NON SEMPLIFICARE, PASSA AL FIX NEL CODICE: individua la causa radice nei file già letti e applica ORA la modifica reale con edit_file/write_file (vietato ripiegare su una soluzione peggiore o rimuovere funzionalità); smetti di accumulare altri test/probe su codice ancora rotto.]';

interface TurnToolState {
  readonly readOnly: boolean;
  hasEditedCode: boolean;
  readonly timedOutTargetsSinceEdit: Set<string>;
  /** Pure read-only tool calls already completed since the last file edit, non-read-only command, or compaction. */
  readonly seenReadCalls: Map<string, number>;
  probesSinceEdit: number;
  lastCmdErrKey: string;
  sameCmdErrStreak: number;
  progressSinceTodo: number;
  todoUpdatedThisTurn: boolean;
  staleTodoNudges: number;
  createTodoNudged: boolean;
}

const REPEAT_GUARD_READ_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'git_status',
  'git_diff',
  'web_search',
  'web_fetch',
  'vault_search',
  'vault_read',
  'memory_search',
  'memory_list_chats',
  'memory_read_chat',
  'delegate_explore',
]);

const PATH_ARG_KEYS: ReadonlySet<string> = new Set(['path', 'dir', 'file']);

/** Canonical key for deduplicating repeated pure read-only tool calls within the same unchanged workspace state. */
export function canonicalReadCallKey(name: string, args: Record<string, unknown>): string {
  const keys = Object.keys(args)
    .filter((k) => args[k] !== undefined && args[k] !== null && args[k] !== '')
    .sort();
  const norm: Record<string, unknown> = {};
  for (const k of keys) {
    const v = args[k];
    if (typeof v === 'string') {
      const trimmed = v.trim();
      norm[k] = PATH_ARG_KEYS.has(k) ? canonicalizeTargetPath(trimmed) : trimmed;
    } else {
      norm[k] = v;
    }
  }
  return `${name}:${JSON.stringify(norm)}`;
}

function isCodeFilePath(filePath: string | null | undefined): boolean {
  return typeof filePath === 'string' && CODE_FILE_RE.test(filePath.trim());
}

const SCRIPT_TARGET_QUOTED_RE = /["']([^"'\r\n|;&<>]+?\.(?:bat|cmd|ps1|psm1|py|mjs|cjs|js|ts|tsx|sh))["']/i;
const SCRIPT_TARGET_BARE_RE = /(?:^|[\s|;&<>=(])([^\s"'|;&<>()]+?\.(?:bat|cmd|ps1|psm1|py|mjs|cjs|js|ts|tsx|sh))(?=$|[\s"'|;&<>)])/i;
const WRAPPER_CMD_BASENAMES = new Set(['npm.cmd', 'npx.cmd', 'pnpm.cmd', 'yarn.cmd', 'code.cmd']);
const SKIP_ERR_LINE_RE = /^(?:exitcode:|stdout:|stderr:|\[errore esecuzione|\[memoria errori|\[diagnosi timeout|\[risultato tool)/i;

function canonicalizeTargetPath(p: string): string {
  return p
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .toLowerCase();
}

function isWrapperCmd(canonicalPath: string): boolean {
  const base = canonicalPath.split('/').pop() ?? canonicalPath;
  return WRAPPER_CMD_BASENAMES.has(base);
}

/**
 * Normalizes a PowerShell/cmd command to its semantic target, stripping variable wrappers (`$out = ...`),
 * temp-log assignments, output redirects (`>`, `2>&1`, `| Out-File`, `| Select-Object`), `cmd.exe /c`,
 * and stdin pipe feeders (`echo 1 | ...`).
 */
export function normalizeCommandTarget(cmd: string): string {
  let s = String(cmd ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  // Split semicolon-chained statements and drop pure temp-variable assignments / log tailers.
  const statements = s
    .split(/\s*;\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  const coreStatements = statements.filter(
    (part) =>
      !/^\$[a-z_]\w*\s*=\s*(?:["'][^"']*["']|\$env:[^\s;]+|join-path\b|new-item\b)/i.test(part) &&
      !/^(?:get-content|gc|cat|type|write-host|write-output|echo)\s+\$[a-z_]\w*\b/i.test(part) &&
      !/^\$[a-z_]\w*(?:\s*\|\s*(?:select-object|out-string|format-table|format-list|more|findstr)\b.*)?$/i.test(part),
  );
  s = coreStatements[0] ?? statements[0] ?? s;

  // Strip PS assignment wrapper (`$out = ...`), call operator (`& `), and trailing redirects/formatting pipes.
  s = s.replace(/^\$[a-z_]\w*\s*=\s*/i, '').trim();
  s = s.replace(/^&\s+/, '').trim();
  s = s.replace(/\s*\|\s*(?:out-file|set-content|add-content|tee-object|select-object|out-string|format-table|format-list|more|findstr|measure-object)\b.*$/i, '');
  s = s.replace(/\s*(?:[12*]?>>?\s*(?:&\d|["'][^"']*["']|\S+))/g, '').trim();

  // Unwrap `cmd(.exe)? /c` or `powershell -Command` and outer quotes.
  s = s.replace(/^(?:cmd(?:\.exe)?)\s+\/[ck]\s+/i, '').trim();
  s = s.replace(/^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[a-z]+\s+)*-(?:command|c)\s+/i, '').trim();
  while ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }

  // Strip stdin feeders (`echo 1 | ...`, `Write-Output "y" | ...`) and inner quotes/redirects.
  s = s.replace(/^(?:echo|write-output)\s+[^|;&]+\|\s*/i, '').trim();
  s = s.replace(/\s*\|\s*(?:out-file|set-content|add-content|tee-object|select-object|out-string|format-table|format-list|more|findstr|measure-object)\b.*$/i, '');
  s = s.replace(/\s*(?:[12*]?>>?\s*(?:&\d|["'][^"']*["']|\S+))/g, '').trim();
  s = s.replace(/^&\s+/, '').trim();
  while ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }

  // Prefer extracting the canonical script file target (.bat/.cmd/.ps1/.py/.js/.ts/.sh) when present.
  const quoted = SCRIPT_TARGET_QUOTED_RE.exec(s);
  if (quoted) {
    const candidate = canonicalizeTargetPath(quoted[1]);
    if (!isWrapperCmd(candidate)) return candidate;
  }
  const bare = SCRIPT_TARGET_BARE_RE.exec(s);
  if (bare) {
    const candidate = canonicalizeTargetPath(bare[1]);
    if (!isWrapperCmd(candidate)) return candidate;
  }

  return s.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
}

function extractNormalizedErrorKey(failureOutput: string): string {
  const lines = String(failureOutput ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (SKIP_ERR_LINE_RE.test(line)) continue;
    const norm = normalizeErrorLine(line).toLowerCase();
    if (norm) return norm.slice(0, 140);
  }
  const first = lines[0] ?? '';
  return normalizeErrorLine(first).toLowerCase().slice(0, 140) || 'unknown';
}

/**
 * Semantic failure signature for doom-loop detection: ignores volatile `timeout_sec`, output wrappers,
 * and timeout duration text so retrying the same hanging/failing command with trivial tweaks still matches.
 */
export function semanticFailureSignature(
  toolName: string,
  args: Record<string, unknown>,
  failureOutput: string,
  timedOut = false,
): string {
  if (toolName === 'run_command') {
    const cmd = typeof args.command === 'string' ? args.command : '';
    const target = normalizeCommandTarget(cmd);
    if (timedOut) return `run_command:timeout:${target}`;
    return `run_command:err:${target}:${extractNormalizedErrorKey(failureOutput)}`;
  }
  const stableArgs: Record<string, unknown> = {};
  for (const k of Object.keys(args).sort()) {
    if (k === 'timeout_sec') continue;
    stableArgs[k] = args[k];
  }
  return `${toolName}:${JSON.stringify(stableArgs)}:${extractNormalizedErrorKey(failureOutput)}`;
}

export interface TruncatedToolInfo {
  name: string;
  path?: string;
}

function extractPathFromRawArgs(raw: string): string | undefined {
  const jsonMatch = /"(?:path|file_path|file)"\s*:\s*"([^"\r\n]+)"/.exec(raw);
  if (jsonMatch?.[1]) return jsonMatch[1].replace(/\\\\/g, '\\').trim() || undefined;
  const xmlMatch = /<parameter=(?:path|file_path|file)\s*>\s*([^<\r\n]+)/.exec(raw);
  return xmlMatch?.[1]?.trim() || undefined;
}

/** Identifies a tool call cut off by finish_reason === 'length' (native, JSON <tool_call>, or Qwen XML). */
export function detectTruncatedTool(
  nativeCalls: readonly WireToolCall[] | undefined,
  extractedCalls: readonly ParsedToolCall[],
  rawText: string,
): TruncatedToolInfo | null {
  if (nativeCalls && nativeCalls.length > 0) {
    const tc = nativeCalls[nativeCalls.length - 1];
    const name = (tc.function?.name ?? '').trim();
    if (name) return { name, path: extractPathFromRawArgs(tc.function?.arguments ?? '') };
  }
  if (extractedCalls.length > 0) {
    const tc = extractedCalls[extractedCalls.length - 1];
    const name = tc.name.trim();
    if (name) {
      const argPath = typeof tc.args.path === 'string' && tc.args.path.trim() ? tc.args.path.trim() : extractPathFromRawArgs(tc.rawArguments);
      return { name, path: argPath };
    }
  }
  if (rawText && (rawText.includes('<tool_call>') || rawText.includes('<function='))) {
    const fnMatch = /<function=([^>\s]+)\s*>/.exec(rawText);
    if (fnMatch?.[1]) return { name: fnMatch[1].trim(), path: extractPathFromRawArgs(rawText) };
    const nameMatch = /"name"\s*:\s*"([^"]+)"/.exec(rawText);
    if (nameMatch?.[1]) return { name: nameMatch[1].trim(), path: extractPathFromRawArgs(rawText) };
  }
  return null;
}

const REASONING_CAP_EXCERPT_CHARS = 1000;

/** Extracts a clean bounded tail excerpt from a long non-repeating reasoning block hit by reasoning-cap. */
function extractReasoningTailExcerpt(reasoning: string, maxChars = REASONING_CAP_EXCERPT_CHARS): string {
  const trimmed = reasoning.trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  let slice = trimmed.slice(trimmed.length - maxChars);
  const paraBreak = slice.indexOf('\n\n');
  if (paraBreak >= 0 && paraBreak < maxChars * 0.45) {
    slice = slice.slice(paraBreak + 2);
  } else {
    const lineBreak = slice.indexOf('\n');
    if (lineBreak >= 0 && lineBreak < maxChars * 0.35) slice = slice.slice(lineBreak + 1);
  }
  return `…${slice.trimStart()}`;
}

/**
 * Produces non-empty wire assistant content after a truncated/looped generation so `messages` always
 * maintains strict `user -> assistant -> user` alternation for llama-server Jinja templates without
 * echoing looping reasoning back into context.
 */
function buildTruncatedAssistantContent(opts: {
  cleanedText: string;
  reasoning: string;
  loopChannel: LoopChannel | null;
  loopReason: LoopReason | null;
}): string {
  if (opts.cleanedText.trim()) return opts.cleanedText;
  if (opts.loopChannel === 'reasoning' && opts.loopReason === 'reasoning-cap') {
    const excerpt = extractReasoningTailExcerpt(opts.reasoning);
    return excerpt
      ? `[Ragionamento interrotto al limite di sicurezza — estratto finale]\n${excerpt}`
      : '[Ragionamento interrotto al limite di sicurezza prima dell’azione.]';
  }
  if (opts.loopChannel === 'reasoning') return '[Ragionamento interrotto per loop ripetitivo.]';
  if (opts.loopChannel === 'tool_calls') return '[Chiamata tool interrotta per loop ripetitivo.]';
  if (opts.loopChannel === 'content') return '[Risposta interrotta per loop ripetitivo.]';
  return '[Generazione interrotta per limite token.]';
}

/** Targeted recovery instruction when finish_reason === 'length' or 'loop' cuts off thinking, a tool call, or visible text. */
export function buildTruncationRecoveryPrompt(opts: {
  truncatedTool: TruncatedToolInfo | null;
  truncatedInReasoning: boolean;
  loopChannel?: LoopChannel | null;
  loopReason?: LoopReason | null;
}): string {
  if (opts.loopChannel === 'reasoning' && opts.loopReason === 'reasoning-cap') {
    return (
      'Hai ragionato a lungo senza ancora passare all’azione, quindi il ragionamento interno è stato fermato al limite di sicurezza. ' +
      'Il ragionamento esteso è stato disattivato per questo passo: passa SUBITO all’azione chiamando direttamente il prossimo tool necessario (o rispondendo in modo conciso).'
    );
  }
  if (opts.loopChannel === 'reasoning') {
    return (
      'Il ragionamento interno è entrato in un loop ripetitivo ed è stato fermato automaticamente. ' +
      'Il ragionamento esteso è stato disattivato per questo passo: agisci SUBITO chiamando direttamente il prossimo tool necessario (o rispondendo brevemente).'
    );
  }
  if (opts.loopChannel === 'tool_calls') {
    const toolName = opts.truncatedTool?.name ? `\`${opts.truncatedTool.name}\`` : 'un tool';
    const target = opts.truncatedTool?.path ? ` (${opts.truncatedTool.path})` : '';
    return `La chiamata a ${toolName}${target} è entrata in un loop ripetitivo ed è stata fermata senza eseguirla. Ripeti l’operazione in modo compatto o dividi la modifica in passi più piccoli.`;
  }
  if (opts.loopChannel === 'content') {
    return 'La risposta è entrata in un loop ripetitivo ed è stata fermata automaticamente. Concludi in modo diretto e conciso senza ripetere il testo precedente.';
  }
  if (opts.truncatedTool) {
    const target = opts.truncatedTool.path ? ` (${opts.truncatedTool.path})` : '';
    if (opts.truncatedTool.name === 'write_file') {
      return (
        `La chiamata a \`write_file\`${target} è stata troncata per limite token e NON è stata eseguita. ` +
        'NON riscrivere l’intero file in un’unica chiamata `write_file`: crea ora una prima versione compatta/scheletro (<= 150–200 righe) ' +
        'oppure dividi il codice in moduli più piccoli, poi aggiungi le sezioni restanti con `edit_file` chirurgici.'
      );
    }
    return `La chiamata al tool \`${opts.truncatedTool.name}\`${target} è stata troncata per limite token e NON è stata eseguita. Ripeti la chiamata in modo più compatto o suddividila in passi più piccoli.`;
  }
  if (opts.truncatedInReasoning) {
    return (
      'Hai esaurito il limite di token nel ragionamento interno prima di produrre output o chiamare un tool. ' +
      'Il ragionamento esteso è stato disattivato per questo passo: agisci SUBITO chiamando direttamente il prossimo tool necessario (o rispondendo brevemente). ' +
      'Se devi creare un file lungo con `write_file`, scrivi prima la struttura base (<= 200 righe) e completa poi con `edit_file`.'
    );
  }
  return 'Riprendi dal punto di interruzione senza ripetere il testo. Se stavi chiamando un tool, ripeti la chiamata completa in passi più piccoli. Nessuna chiamata del frammento interrotto è stata eseguita.';
}

const INTERNAL_USER_MSG_RE =
  /^(?:\[RIEPILOGO DEL CONTESTO PRECEDENTE\]|<stato_compito>|\[VERIFICA OBBLIGATORIA PRIMA DI CONCLUDERE\]|\[ALLINEA CHECKLIST PRIMA DI CHIUDERE|AUDIT OBBLIGATORIO DI COMPLETAMENTO \/GOAL:|Continua autonomamente verso il completamento|Riprendi dal punto di interruzione|La chiamata (?:a|al tool) |Hai esaurito il limite di token nel ragionamento|Hai ragionato a lungo|Il ragionamento interno è entrato in un loop|La risposta è entrata in un loop)/;

/**
 * Finds the index in `messages` (LLM history) corresponding to `ui[uiIdx]` (a `UserMessage`).
 * Uses exact `uiId` when present, falling back to ordinal matching over non-internal user messages for legacy saved chats.
 */
export function findApiIndexForUserPrompt(
  ui: readonly UiMessage[],
  messages: readonly ChatMessage[],
  uiIdx: number,
): number {
  const target = ui[uiIdx];
  if (!target || target.kind !== 'user') return -1;
  if (uiIdx === 0) return 0;
  const byId = messages.findIndex((m) => m.role === 'user' && m.uiId === target.id);
  if (byId >= 0) return byId;

  // Legacy saved chats without `uiId`: match by ordinal among real user turns.
  let userOrdinal = 0;
  for (let i = 0; i < uiIdx; i++) {
    if (ui[i].kind === 'user') userOrdinal++;
  }
  const realUserIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    if (INTERNAL_USER_MSG_RE.test(m.content)) continue;
    realUserIndices.push(i);
  }
  if (userOrdinal < realUserIndices.length) return realUserIndices[userOrdinal];
  return -1;
}

interface ChatMeta {
  id: string;
  projectRoot: string | null;
  createdAt: number;
  /** Timestamp of the last real message/turn activity (never bumped by opening, switching or renaming). */
  updatedAt: number;
  title: string;
  titleCustom: boolean;
  /** true once a file exists on disk (empty chats are never written). */
  persisted: boolean;
  /** true when messages/title changed since the last disk write. */
  dirty: boolean;
}

interface TurnOptions {
  showUser: boolean;
  displayText?: string;
  cycle?: number | null;
  audit?: boolean;
  /** Text used for vault ranking / [[wikilinks]] instead of the literal prompt (goal cycles). */
  vaultPrompt?: string;
}

interface TurnOutcome {
  text: string;
  aborted: boolean;
  failed: boolean;
  /** Set with `failed`: why the turn failed (night shift recovery picks the strategy from it). */
  failureKind?: TurnFailureKind;
  failureMessage?: string;
}

/** Night shift: git checkpoint state of one /goal (one commit per completed checklist item on a dedicated branch). */
interface GoalCheckpointState extends GoalReportCheckpoint {
  enabled: boolean;
  startCommit: string | null;
  /** Titles of the items already covered by a checkpoint (or done before the goal started). */
  committedDone: Set<string>;
}

/** A turn-level loop (same reads/errors/truncations repeated): recoverable by changing strategy. */
class TurnLoopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnLoopError';
  }
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof Error && err.name === 'AbortError');
}

/** Night shift: longest gap between two rewrites of the live goal report inside one long cycle. */
const GOAL_PROGRESS_INTERVAL_MS = 5 * 60_000;

export class AgentRunner {
  private messages: ChatMessage[] = [];
  private ui: UiMessage[] = [];
  private state: AgentState;
  private abortCtl: AbortController | null = null;
  private approvals = new Map<string, (d: ApprovalDecision) => void>();
  private calibration = 1;
  private lastPromptTokens: number | null = null;
  private branch: { branch: string | null; isWorktree: boolean } = { branch: null, isWorktree: false };
  private current: Promise<void> | null = null;
  private readonly sessions: SessionStore;
  private readonly chats: ChatStore;
  private chat: ChatMeta = { id: newChatId(), projectRoot: null, createdAt: Date.now(), updatedAt: Date.now(), title: '', titleCustom: false, persisted: false, dirty: false };
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  // ---- Message queue (FIFO when running; cleared on stop, drained automatically on turn end)
  private queue: Array<{ item: QueuedMessage; resolve: () => void; /** Sent while a goal was running: never starts another goal. */ noAutoGoal: boolean }> = [];
  private draining = false;
  // ---- Stable system prompt cache (preserves llama-server KV cache across turns)
  private baseSystemPrompt: string | null = null;
  private baseSystemKey = '';
  private baseVaultText = '';
  private baseTodosSig = '';
  /** CUCK.md / AGENTS.md / CLAUDE.md snapshot taken at turn start; its signature is part of baseSystemKey. */
  private projectMemory: ProjectMemory | null = null;
  // ---- Vault Brain & long-horizon memory state
  private vaultText = '';
  private memoryRecallText = '';
  private turnWorkingMemoryText = '';
  private turnResumeText = '';
  /**
   * Checklist block frozen at the first request of the turn. Re-rendering it after every update_todo would change the
   * last user message mid-turn and force llama-server to re-process every tool round after it (measured: ~45% of the
   * requests re-evaluated >2k prompt tokens). The update_todo tool result already reports the fresh state.
   */
  private turnTodosText: string | null = null;
  private readonly workingMemory = new SessionWorkingMemory();
  private readonly tracker = new FailureTracker();
  private readonly touched = new Map<string, { added: number; deleted: number }>();
  /**
   * Content of each file before its first edit since the last user prompt / goal start (null = did not exist).
   * Lets the stub scanner ignore pre-existing markers and gives the Fresh-Eyes Auditor an exact diff, in or out of git.
   */
  private readonly editBaseline = new Map<string, string | null>();
  /** Last real run_command outcomes (command, ok, output tail) for the Fresh-Eyes Auditor. */
  private recentCommands: AuditCommandRecord[] = [];
  private commandLog: string[] = [];
  private goalNote: GoalNoteSpec | null = null;
  /** Plan note of the plan approved last in this chat, until the next prompt: a /goal started right after links to it. */
  private approvedPlanNote: string | null = null;
  /** The approved plan has been executed (its goal ended): it leaves the system prompt but stays in state and history. */
  private planConsumed = false;
  private doneTodoTitles = new Set<string>();
  // ---- Deterministic compaction state (see task-state.ts): everything here is durable session data, never model text
  /** Archived turns of every lossless compaction of this chat (persisted with the chat). */
  private archiveRefs: ArchiveRef[] = [];
  /** The running turn's own instruction: the user message or the cycle / audit / recovery / fix-list prompt. */
  private turnInstruction = '';
  /** Counts successful edits; `fileEditSeq` / `lastVerification.editSeq` tell which files changed after the last verification. */
  private editSeq = 0;
  private readonly fileEditSeq = new Map<string, number>();
  private lastVerification: { command: string; ok: boolean; timedOut: boolean; tail: string; editSeq: number } | null = null;
  private toolTokens: { key: string; tokens: number } | null = null;
  // ---- Night shift (/goal non presidiato)
  private goalCheckpoint: GoalCheckpointState | null = null;
  /** Night shift: rewrites the crash-safe live report of the running goal (null outside /goal). */
  private goalProgressWriter: (() => Promise<void>) | null = null;
  private goalProgressAt = 0;
  private goalProgressDone = -1;
  /** The goal deadline (+ grace) cut the run: the abort is not reported as a user stop. */
  private goalDeadlineHit = false;

  constructor(private readonly opts: AgentRunnerOptions) {
    this.sessions = new SessionStore(opts.sessionsDir);
    this.chats = opts.chats ?? new ChatStore(opts.chatsDir ?? path.join(path.dirname(opts.sessionsDir), 'chats'));
    // UX v3: deep thinking and auto-approval are always on (the security tiers in runTool still apply).
    this.state = {
      mode: 'code',
      think: 'on',
      thinkActive: true,
      autoApprove: true,
      sessionApproved: false,
      running: false,
      phase: 'idle',
      goal: null,
      todos: [],
      context: { used: 0, max: opts.getNCtx() ?? DEFAULT_NCTX, pct: 0, compactions: 0 },
      lastPlan: null,
      planReady: false,
      planNotePath: null,
      planNoteHash: null,
      sessionName: null,
      tokPerSec: null,
      activeCommand: null,
      chatId: this.chat.id,
      queue: [],
    };
    this.refreshContext();
  }

  // ------------------------------------------------------------ public API
  getState(): AgentState {
    this.refreshContext();
    return this.snapshot();
  }

  getMessages(): UiMessage[] {
    return this.ui.map((m) => ({ ...m }));
  }

  /** Resolves when the current run (turn / goal loop) has finished. */
  idle(): Promise<void> {
    return this.current ?? Promise.resolve();
  }

  /** Raw composer input. While running, queues FIFO (except /stop). Returned promise settles once this input finishes or is cancelled. */
  async submit(raw: string): Promise<void> {
    const text = (raw ?? '').trim();
    if (!text) return;
    const slash = parseSlash(text);
    if (slash?.cmd === '/stop') {
      this.stop();
      return;
    }
    if (this.state.running || this.queue.length > 0) {
      const item: QueuedMessage = { id: randomUUID(), text, ts: Date.now() };
      const done = new Promise<void>((resolve) => {
        this.queue.push({ item, resolve, noAutoGoal: this.activeGoal() !== null });
      });
      this.emitState();
      if (!this.state.running) queueMicrotask(() => void this.drainQueue());
      return done;
    }
    await this.executeInput(text);
  }

  removeQueued(id: string): void {
    const idx = this.queue.findIndex((q) => q.item.id === id);
    if (idx < 0) return;
    const [removed] = this.queue.splice(idx, 1);
    removed.resolve();
    this.emitState();
  }

  clearQueue(): void {
    if (this.queue.length === 0) return;
    const dropped = this.queue.splice(0, this.queue.length);
    for (const q of dropped) q.resolve();
    this.emitState();
  }

  private async executeInput(text: string, noAutoGoal = false): Promise<void> {
    const slash = parseSlash(text);
    try {
      if (slash) await this.handleSlash(slash.cmd, slash.args);
      else await this.runPlain(text, noAutoGoal);
    } catch (err) {
      this.addSystem('error', (err as Error).message);
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.state.running && this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.emitState();
        try {
          await this.executeInput(next.item.text, next.noAutoGoal);
        } finally {
          next.resolve();
        }
      }
    } finally {
      this.draining = false;
      if (!this.state.running && this.queue.length > 0) {
        queueMicrotask(() => void this.drainQueue());
      }
    }
  }

  setMode(mode: Mode): void {
    this.state.mode = mode;
    this.emitState();
  }

  setThink(think: ThinkSetting): void {
    this.state.think = think;
    if (think === 'on') this.state.thinkActive = true;
    else if (think === 'off') this.state.thinkActive = false;
    this.emitState();
  }

  setAutoApprove(on: boolean): void {
    this.state.autoApprove = on;
    this.emitState();
  }

  respondApproval(messageId: string, decision: ApprovalDecision): void {
    const resolve = this.approvals.get(messageId);
    if (!resolve) return;
    this.approvals.delete(messageId);
    resolve(decision);
  }

  stop(): void {
    this.clearQueue();
    this.abortCtl?.abort();
    for (const [id, resolve] of [...this.approvals]) {
      this.approvals.delete(id);
      resolve('reject');
    }
    if (this.saveTimer) void this.flushSave();
  }

  async approvePlan(): Promise<void> {
    if (this.state.running) return this.notice('warn', BUSY_TEXT);
    if (!this.state.lastPlan) return this.notice('warn', 'Nessun piano da approvare: usa prima /plan <task>.');
    // The version saved in the vault wins when the user edited it in Obsidian (anything else keeps the in-memory plan).
    const noteRel = await this.adoptPlanFromVault();
    let prompt = APPROVE_PROMPT;
    const root = this.opts.getRoot();
    const missing = root ? findMissingPlanPaths(this.state.lastPlan, root) : [];
    if (missing.length > 0) {
      const warning = `Attenzione — il piano cita file che NON esistono nel progetto: ${missing.join(', ')}. Prima di modificarli verifica il percorso reale (list_files / search); se vanno creati, creali esplicitamente.`;
      this.addSystem('warn', warning);
      prompt = `${APPROVE_PROMPT}\n\n${warning}`;
    }
    this.approvedPlanNote = noteRel;
    this.planConsumed = false;
    const plan = this.state.lastPlan;
    const goalText = `Esegui il piano approvato${noteRel ? ` (nota [[${noteRel.replace(/\.md$/i, '')}|piano]])` : ''}:\n\n${plan}`;
    // The approved plan is a goal: Fresh-Eyes audit, report and checklist apply; the plan note is closed when the goal ends.
    await this.startGoal(goalText, null, null, {
      displayText: '/approve',
      startPrompt: `${prompt}\n\n${buildGoalStartPrompt()}`,
      onEnd: async (phase, touchedAtStart) => {
        this.planConsumed = true;
        if (noteRel) await this.closePlanNote(noteRel, phase === 'done' ? 'eseguito' : 'interrotto', touchedAtStart, 0);
      },
    });
  }

  // ------------------------------------------------------------ plan notes (Obsidian)
  /** Title/path pairs of the vault notes injected or opened with vault_read during the plan turn. */
  private planVaultNotes(): Array<{ path: string; title: string }> {
    const vault = this.opts.vault;
    if (!vault?.isActive()) return [];
    const out = new Map<string, string>();
    for (const i of vault.getTurnContext()?.injections ?? []) if (/\.(md|canvas)$/i.test(i.path)) out.set(i.path, i.title);
    for (const n of vault.readLogNotes()) if (!out.has(n.path)) out.set(n.path, n.title);
    return [...out].map(([p, title]) => ({ path: p, title }));
  }

  /** Saves the plan as `_cuckCoDe/Plans/<date>-<slug>.md` when the vault is writable. Best effort: the in-memory plan stays authoritative. */
  private async savePlanNote(plan: string, request: string): Promise<void> {
    this.state.planNotePath = null;
    this.state.planNoteHash = null;
    const vault = this.opts.vault;
    if (!vault?.isWritable()) return;
    try {
      const now = new Date();
      const title = planTitleFrom(request);
      const content = buildPlanNote({
        plan,
        title,
        project: this.projectName(),
        hub: this.opts.memory?.projectHubName(this.projectKey()) ?? undefined,
        chatId: this.chat.id,
        now,
        notes: this.planVaultNotes(),
      });
      const rel = await vault.createWorkNote('Plans', planNoteBase(now, title), content);
      this.state.planNotePath = rel;
      this.state.planNoteHash = contentHash(content);
      this.addSystem('info', `Piano salvato nel vault: ${rel}. Puoi modificarlo in Obsidian prima di /approve.`, rel);
    } catch (err) {
      this.addSystem('warn', `Piano non salvato nel vault: ${(err as Error).message}`);
    }
  }

  /**
   * /approve: when the plan note exists, runs the version saved there (edited in Obsidian) and marks it `stato: approvato`.
   * Returns the note path when it is the live note of this plan, else null.
   */
  private async adoptPlanFromVault(): Promise<string | null> {
    const vault = this.opts.vault;
    const rel = this.state.planNotePath;
    if (!rel || !vault?.isWritable()) return null;
    try {
      const disk = await vault.readManagedNote(rel);
      if (disk === null) return null;
      if (contentHash(disk) !== this.state.planNoteHash) {
        const edited = extractPlanSection(disk);
        if (edited) {
          const changed = edited !== this.state.lastPlan?.replace(/\r\n/g, '\n').trim();
          this.state.lastPlan = edited;
          if (changed) this.addSystem('info', 'Piano modificato in Obsidian: eseguo la versione salvata nel vault.', rel);
        } else {
          this.addSystem('warn', `La sezione «## Piano» della nota ${rel} è vuota o mancante: eseguo il piano in memoria.`, rel);
        }
      }
      const next = setPlanState(disk, 'approvato');
      await vault.updateManagedNote(rel, next);
      this.state.planNoteHash = contentHash(next);
      return rel;
    } catch (err) {
      this.addSystem('warn', `Nota del piano non aggiornata: ${(err as Error).message}`);
      return null;
    }
  }

  /** End of an approved run: `stato: eseguito | interrotto` and the `## Esito` section (the `## Piano` body is never touched). */
  private async closePlanNote(rel: string, state: PlanState, touchedBefore: ReadonlyMap<string, { added: number; deleted: number }>, commandsBefore: number): Promise<void> {
    const vault = this.opts.vault;
    if (!vault?.isWritable()) return;
    try {
      const disk = await vault.readManagedNote(rel);
      if (disk === null) return;
      const root = this.opts.getRoot();
      const files = this.goalTouched(touchedBefore).map((f) => (root && path.isAbsolute(f.file) ? path.relative(root, f.file).split(path.sep).join('/') : f.file.replace(/\\/g, '/')));
      const date = new Date();
      const pad = (n: number): string => String(n).padStart(2, '0');
      const outcome = renderPlanOutcome({
        state,
        date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
        files,
        commands: [...new Set(this.commandLog.slice(commandsBefore))],
      });
      const next = setPlanOutcome(setPlanState(disk, state), outcome);
      await vault.updateManagedNote(rel, next);
      if (this.state.planNotePath === rel) this.state.planNoteHash = contentHash(next);
    } catch (err) {
      this.addSystem('warn', `Esito del piano non scritto nel vault: ${(err as Error).message}`);
    }
  }

  /** /goal started from a dropped note (§6.10): note body = goal, "- [ ]" items = initial todos, linked notes = spec. */
  async startGoalFromNote(spec: GoalNoteSpec): Promise<void> {
    if (this.state.running) return this.notice('warn', BUSY_TEXT);
    try {
      await this.startGoal(spec.goalText, spec);
    } catch (err) {
      this.addSystem('error', (err as Error).message);
    }
  }

  /** `focus` (optional, /compact [tema]) steers the stage-2 summary towards a topic. */
  async compactNow(focus?: string): Promise<void> {
    if (this.state.running) return this.notice('warn', BUSY_TEXT);
    await this.work(async (signal) => {
      await this.compact(true, signal, focus);
    });
  }

  /** /clear: a new empty chat in the same project (the previous one stays saved). */
  async clear(): Promise<void> {
    if (this.state.running) return this.notice('warn', BUSY_TEXT);
    await this.newChat(this.chat.projectRoot ?? this.projectKey());
  }

  /**
   * Rewinds the active conversation to right before the given UI user message and returns its original text
   * so the composer can restore it for editing/resending.
   */
  async undoPrompt(messageId: string): Promise<{ text: string }> {
    if (this.state.running) throw new Error('Ferma prima l’agente in esecuzione.');
    const uiIdx = this.ui.findIndex((m) => m.id === messageId && m.kind === 'user');
    if (uiIdx < 0) throw new Error('Prompt non trovato nella conversazione.');
    const target = this.ui[uiIdx];
    if (target.kind !== 'user') throw new Error('Prompt non trovato nella conversazione.');

    const apiIdx = findApiIndexForUserPrompt(this.ui, this.messages, uiIdx);
    if (apiIdx < 0) {
      throw new Error('Impossibile annullare questo prompt perché precede una compattazione del contesto.');
    }

    this.ui = this.ui.slice(0, uiIdx);
    this.messages = this.messages.slice(0, apiIdx);
    this.baseSystemPrompt = null;
    this.baseSystemKey = '';
    this.baseVaultText = '';
    this.baseTodosSig = '';
    this.lastPromptTokens = null;
    this.turnWorkingMemoryText = '';
    this.turnResumeText = '';
    this.turnTodosText = null;
    this.workingMemory.reset();
    this.workingMemory.hydrateFromUi(this.ui);
    this.tracker.reset();
    this.goalNote = null;
    this.doneTodoTitles.clear();
    this.state.goal = null;
    this.state.lastPlan = null;
    this.planConsumed = false;
    this.state.planReady = false;
    this.state.planNotePath = null;
    this.state.planNoteHash = null;
    this.approvedPlanNote = null;
    this.state.tokPerSec = null;
    this.state.mode = 'code';
    this.state.activeCommand = null;
    if (this.ui.length === 0) {
      this.state.todos = [];
      this.touched.clear();
      this.resetVerificationState();
      this.commandLog = [];
      this.state.context.compactions = 0;
    }

    this.chat.dirty = true;
    this.chat.updatedAt = Date.now();
    this.refreshContext();
    this.opts.emit({ type: 'messages:reset', messages: this.getMessages() });
    this.emitState();
    if (this.chat.persisted) await this.flushSave();
    this.opts.onChatChanged?.();
    return { text: target.text };
  }

  // ------------------------------------------------------------ chats (auto-saved conversations)
  /** Throws while a run is active: switching chat/project under a running agent would mix histories. */
  assertCanSwitch(): void {
    if (this.state.running) throw new Error(SWITCH_BLOCKED_TEXT);
  }

  getActiveChat(): ActiveChat | null {
    const projectRoot = this.chat.projectRoot ?? this.projectKey();
    return projectRoot ? { projectRoot, chatId: this.chat.id, persisted: this.chat.persisted } : null;
  }

  /** Starts a new empty chat for `projectRoot` (written to disk only after its first message). */
  async newChat(projectRoot: string | null, o: { discardCurrent?: boolean } = {}): Promise<ActiveChat | null> {
    this.assertCanSwitch();
    if (o.discardCurrent) this.cancelSave();
    else await this.flushSave();
    this.assertCanSwitch();
    this.resetConversation();
    const now = Date.now();
    this.chat = { id: newChatId(now), projectRoot, createdAt: now, updatedAt: now, title: '', titleCustom: false, persisted: false, dirty: false };
    this.finishChatSwitch();
    return this.getActiveChat();
  }

  /** Restores a saved chat: LLM history, UI messages, todos, plan, goal snapshot and compactions. */
  async openChat(file: ChatFile): Promise<ActiveChat | null> {
    this.assertCanSwitch();
    await this.flushSave();
    this.assertCanSwitch();
    this.resetConversation();
    this.messages = repairDanglingToolCalls(file.messages);
    this.ui = file.ui.map((m) =>
      m.kind === 'assistant'
        ? { ...m, streaming: false }
        : m.kind === 'tool' && (m.status === 'running' || m.status === 'pending_approval')
          ? { ...m, status: 'rejected' as const }
          : m,
    );
    this.state.todos = file.todos ?? [];
    this.state.lastPlan = file.lastPlan ?? null;
    this.planConsumed = this.planConsumedIn(this.ui);
    this.state.planReady = file.planReady === true && !!file.lastPlan;
    this.state.planNotePath = file.lastPlan ? (file.planNotePath ?? null) : null;
    this.state.planNoteHash = file.lastPlan ? (file.planNoteHash ?? null) : null;
    this.approvedPlanNote = null;
    this.state.goal = file.goal ? { ...file.goal, phase: file.goal.phase === 'working' || file.goal.phase === 'audit' ? 'stopped' : file.goal.phase } : null;
    this.state.context.compactions = file.compactions ?? 0;
    this.archiveRefs = sanitizeArchiveRefs(file.archive);
    this.workingMemory.hydrateFromUi(this.ui);
    this.hydrateVerificationFromUi();
    this.chat = {
      id: file.id,
      projectRoot: file.projectRoot,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
      title: file.title,
      titleCustom: file.titleCustom === true,
      persisted: true,
      dirty: false,
    };
    this.finishChatSwitch();
    return this.getActiveChat();
  }

  /** Manual rename of the active chat (kept in memory until the first save for an empty chat). */
  async renameActiveChat(title: string): Promise<void> {
    this.chat.title = cleanTitle(title);
    this.chat.titleCustom = true;
    this.chat.dirty = true;
    if (this.chat.persisted) await this.flushSave();
    else this.opts.onChatChanged?.();
  }

  /** Surfaces a memory fact added manually from the UI on the very next turn without invalidating the KV cache. */
  notifyMemoryFact(category: import('../../shared/types').MemoryCategory, text: string): void {
    this.workingMemory.recordLearnedFact(category, text);
    if (this.messages.length === 0) this.baseSystemPrompt = null;
  }

  private resetConversation(): void {
    this.clearQueue();
    this.messages = [];
    this.ui = [];
    this.calibration = 1;
    this.lastPromptTokens = null;
    this.vaultText = '';
    this.memoryRecallText = '';
    this.turnWorkingMemoryText = '';
    this.turnResumeText = '';
    this.turnTodosText = null;
    this.workingMemory.reset();
    this.baseSystemPrompt = null;
    this.baseSystemKey = '';
    this.baseVaultText = '';
    this.baseTodosSig = '';
    this.tracker.reset();
    this.touched.clear();
    this.resetVerificationState();
    this.archiveRefs = [];
    this.turnInstruction = '';
    this.commandLog = [];
    this.goalNote = null;
    this.doneTodoTitles.clear();
    this.opts.vault?.resetSession();
    this.planConsumed = false;
    Object.assign(this.state, {
      mode: 'code',
      activeCommand: null,
      todos: [],
      lastPlan: null,
      planReady: false,
      planNotePath: null,
      planNoteHash: null,
      goal: null,
      sessionApproved: false,
      sessionName: null,
      tokPerSec: null,
    });
    this.state.context.compactions = 0;
  }

  private finishChatSwitch(): void {
    this.state.chatId = this.chat.id;
    this.refreshContext();
    this.opts.emit({ type: 'messages:reset', messages: this.getMessages() });
    this.emitState();
    this.opts.onChatChanged?.();
  }

  private projectKey(): string | null {
    return this.opts.getProjectRoot ? this.opts.getProjectRoot() : this.opts.getRoot();
  }

  private cancelSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  /** Debounced auto-save (400 ms) after every message add/update. */
  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.writeChat();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Immediate save (turn end, stop, chat switch). Empty chats are not written. */
  private async flushSave(): Promise<void> {
    this.cancelSave();
    await this.writeChat();
  }

  private async writeChat(): Promise<void> {
    const chat = this.chat;
    if (this.ui.length === 0 && !chat.persisted) return;
    if (chat.persisted && !chat.dirty) return;
    const projectRoot = chat.projectRoot ?? this.projectKey();
    if (!projectRoot) return;
    chat.projectRoot = projectRoot;
    if (!chat.titleCustom) chat.title = deriveTitle(this.ui.find((m) => m.kind === 'user')?.text);
    const file: ChatFile = {
      version: 1,
      id: chat.id,
      projectRoot,
      title: chat.title,
      titleCustom: chat.titleCustom,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      messages: this.messages,
      ui: this.ui,
      todos: this.state.todos,
      lastPlan: this.state.lastPlan,
      planReady: this.state.planReady,
      planNotePath: this.state.planNotePath ?? null,
      planNoteHash: this.state.planNoteHash ?? null,
      goal: this.state.goal,
      compactions: this.state.context.compactions,
      archive: this.archiveRefs,
    };
    try {
      await this.chats.save(file);
      chat.persisted = true;
      chat.dirty = false;
      void this.opts.memory?.recordChat(file).catch(() => undefined);
      if (this.chat === chat) this.opts.onChatChanged?.();
    } catch {
      /* auto-save is best effort: the in-memory conversation stays authoritative */
    }
  }

  async save(name?: string): Promise<SessionInfo> {
    const root = this.opts.getRoot();
    if (!root) throw new Error('Nessun workspace aperto: impossibile salvare la sessione.');
    const info = await this.sessions.save(root, this.sessionPayload(name || 'latest'));
    this.state.sessionName = info.name;
    this.emitState();
    return info;
  }

  async resume(name?: string): Promise<void> {
    if (this.state.running) return this.notice('warn', BUSY_TEXT);
    const root = this.opts.getRoot();
    if (!root) throw new Error('Nessun workspace aperto.');
    const data = await this.sessions.load(root, name || 'latest');
    this.clearQueue();
    this.baseSystemPrompt = null;
    this.baseSystemKey = '';
    this.baseVaultText = '';
    this.baseTodosSig = '';
    this.messages = repairDanglingToolCalls(data.messages);
    this.ui = data.ui.map((m) => (m.kind === 'assistant' ? { ...m, streaming: false } : m.kind === 'tool' && (m.status === 'running' || m.status === 'pending_approval') ? { ...m, status: 'rejected' as const } : m));
    this.state.todos = data.todos ?? [];
    this.state.lastPlan = data.lastPlan ?? null;
    this.planConsumed = this.planConsumedIn(this.ui);
    this.state.planReady = false;
    this.state.planNotePath = data.lastPlan ? (data.planNotePath ?? null) : null;
    this.state.planNoteHash = data.lastPlan ? (data.planNoteHash ?? null) : null;
    this.approvedPlanNote = null;
    // Mode, thinking and auto-approval are not restored: coding with deep thinking is always the starting point.
    this.state.mode = 'code';
    this.state.activeCommand = null;
    this.state.sessionApproved = false;
    this.state.goal = null;
    this.state.sessionName = data.name;
    this.state.context.compactions = data.compactions ?? 0;
    this.archiveRefs = sanitizeArchiveRefs(data.archive);
    this.refreshContext();
    this.opts.emit({ type: 'messages:reset', messages: this.getMessages() });
    this.emitState();
    this.chat.dirty = true;
    this.chat.updatedAt = Date.now();
    this.scheduleSave();
  }

  listSessions(): Promise<SessionInfo[]> {
    const root = this.opts.getRoot();
    return root ? this.sessions.list(root) : Promise.resolve([]);
  }

  /**
   * A plain message (no slash) in the default mode: "continua" after an unfinished goal resumes it, a work request starts as /goal
   * (deterministic `classifyUserMessage`, setting `autoGoal`), anything else is the normal single turn.
   */
  private async runPlain(text: string, noAutoGoal: boolean): Promise<void> {
    if (this.opts.getSettings().autoGoal !== false && !noAutoGoal && this.state.mode === 'code') {
      const last = this.state.goal;
      if (last && last.phase !== 'done' && last.phase !== 'working' && last.phase !== 'audit' && isContinueMessage(text)) {
        return this.startGoal(last.text, null, null, { displayText: text, resume: true, notice: 'Goal ripreso: stesso obiettivo e stessa checklist.' });
      }
      if (classifyUserMessage(text) === 'work') {
        return this.startGoal(text, null, null, { displayText: text, notice: AUTO_GOAL_NOTICE });
      }
    }
    return this.runUser(text, { showUser: true });
  }

  // ------------------------------------------------------------ slash commands
  private async handleSlash(cmd: string, args: string): Promise<void> {
    switch (cmd) {
      case '/goal':
        if (!args) return this.notice('warn', 'Uso: /goal [--entro HH:MM | --ore N] <obiettivo da raggiungere>');
        {
          const parsed = parseGoalArgs(args, new Date());
          if (!parsed.text) return this.notice('warn', 'Uso: /goal [--entro HH:MM | --ore N] <obiettivo da raggiungere>');
          return this.startGoal(parsed.text, null, parsed.deadline);
        }
      case '/approve':
        return this.approvePlan();
      case '/compact':
        return this.compactNow(args || undefined);
      case '/init':
        return this.initProject();
      case '/status':
        return this.showStatus();
      case '/report':
        return this.showReport();
      case '/clear':
        return this.clear();
      case '/remember': {
        if (!args) return this.notice('warn', 'Uso: /remember <preferenza, decisione o fatto da ricordare>');
        if (!this.opts.memory) return this.notice('warn', 'Memoria persistente non attiva.');
        const root = this.projectKey();
        const saved = await this.opts.memory.addFact({
          category: 'preference',
          text: args,
          scope: root ? 'project' : 'global',
          projectRoot: root,
          sourceChatId: this.chat.id,
          pinned: true,
          source: 'user',
        });
        this.workingMemory.recordLearnedFact(saved.category, saved.text);
        if (this.messages.length === 0) this.baseSystemPrompt = null; // keep KV cache intact mid-chat; working memory carries it immediately
        this.addSystem('info', `Salvato in memoria (${saved.scope}): «${saved.text}»`);
        return;
      }
      case '/code':
      case '/boost':
        // Coding with deep thinking is the default: these are just a normal message.
        if (!args) return this.notice('info', 'Il coding con ragionamento profondo è già il comportamento predefinito: scrivi direttamente la richiesta.');
        return this.runUser(args, { showUser: true });
      default: {
        const retired = RETIRED_COMMANDS[cmd];
        if (retired) return this.notice('info', retired);
        const mode = modeFromSlash(cmd);
        if (!mode) return this.notice('warn', `Comando sconosciuto: ${cmd}. Comandi disponibili nell’autocompletamento (/).`);
        // One-shot: this run uses `mode`, then the state returns to code.
        const prompt = args || (mode === 'review' ? buildReviewPrompt(await this.isGitWorkspace()) : mode === 'grill' ? DEFAULT_GRILL_PROMPT : '');
        if (!prompt) {
          const hint = SLASH_COMMANDS.find((c) => c.cmd === cmd)?.args ?? '<testo>';
          return this.notice('warn', `Uso: ${cmd} ${hint}`);
        }
        return this.runUser(prompt, { showUser: true, displayText: args ? `${cmd} ${args}` : cmd }, mode);
      }
    }
  }

  private async isGitWorkspace(): Promise<boolean> {
    const root = this.opts.getRoot();
    return Boolean(root && (await this.opts.git.toplevel(root).catch(() => null)));
  }

  /** /init: one-shot code turn that verifies the real commands and writes/updates CUCK.md. */
  private async initProject(): Promise<void> {
    const root = this.opts.getRoot();
    if (!root) return this.notice('warn', 'Apri prima una cartella di progetto: /init scrive CUCK.md nella sua root.');
    let existing: string | null = null;
    try {
      existing = normalizeProjectMemory(fs.readFileSync(path.join(root, 'CUCK.md'), 'utf8'), 4000);
    } catch {
      existing = null;
    }
    return this.runUser(buildInitPrompt(existing), { showUser: true, displayText: '/init' });
  }

  /** /status: local snapshot, no LLM call. */
  private showStatus(): void {
    this.refreshContext();
    const s = this.opts.getSettings();
    const c = this.state.context;
    const st = todoStats(this.state.todos);
    const hhmm = (ms: number): string => {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    };
    const lines = [
      'Stato cuckCoDe',
      `- Modello: ${this.opts.getModelAlias?.() ?? 'n/d'} · quant ${s.modelQuant} · ragionamento ${s.reasoningEffort}`,
      `- Contesto: ${c.used} / ${c.max} token (${c.pct}%) · compattazioni: ${c.compactions}`,
      `- Velocità: ${this.state.tokPerSec != null ? `${this.state.tokPerSec.toFixed(1)} tok/s` : 'n/d'}`,
      `- Modalità: ${this.state.mode}`,
      `- Checklist: ${st.done}/${st.total}`,
    ];
    const g = this.state.goal;
    if (g) {
      const parts = [`fase ${g.phase}`, `ciclo ${g.cycle}/${g.maxCycles > 0 ? g.maxCycles : '∞'}`, `recuperi ${g.recoveries ?? 0}`];
      if (g.deadline) parts.push(`scadenza ${hhmm(g.deadline)}`);
      if (g.reportPath) parts.push(`report ${g.reportPath}`);
      lines.push(`- Goal: ${parts.join(' · ')}`);
    }
    const mem = loadProjectMemory(this.opts.getRoot());
    lines.push(`- Memoria di progetto: ${mem ? `${mem.file} (${mem.text.length} caratteri)` : 'nessuna'}`);
    this.addSystem('info', lines.join('\n'));
  }

  /** /report: shows the last /goal report of this project (goal.reportPath, else the newest `.cuckcode/reports/goal-*.md`). */
  private async showReport(): Promise<void> {
    const root = this.opts.getRoot();
    const none = (): void => this.notice('info', 'Nessun report /goal in questo progetto.');
    if (!root) return none();
    const dir = path.join(root, '.cuckcode', 'reports');
    const inDir = (p: string): boolean => path.dirname(path.resolve(p)) === path.resolve(dir);
    let file: string | null = null;
    const hinted = this.state.goal?.reportPath ? path.resolve(root, this.state.goal.reportPath) : null;
    if (hinted && inDir(hinted) && fs.existsSync(hinted)) file = hinted;
    if (!file) {
      const names = (await fs.promises.readdir(dir).catch(() => [] as string[])).filter((n) => /^goal-.+\.md$/i.test(n));
      const stamped = await Promise.all(
        names.map(async (n) => ({ n, t: (await fs.promises.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })),
      );
      stamped.sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1));
      if (stamped[0]) file = path.join(dir, stamped[0].n);
    }
    if (!file) return none();
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch {
      return none();
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    this.addSystem('info', `Report /goal: ${rel}`);
    this.addSystem('info', text.length > REPORT_SHOW_MAX_CHARS ? `${text.slice(0, REPORT_SHOW_MAX_CHARS)}\n[… report troncato: file completo in ${rel}]` : text);
  }

  // ------------------------------------------------------------ run orchestration
  private work(fn: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const ctl = new AbortController();
    this.abortCtl = ctl;
    this.state.running = true;
    this.state.phase = 'generating';
    this.emitState();
    const run = (async () => {
      try {
        await fn(ctl.signal);
        if (ctl.signal.aborted && !this.goalDeadlineHit) this.addSystem('info', 'Interrotto dall’utente.');
      } catch (err) {
        if (isAbort(err, ctl.signal)) {
          if (!this.goalDeadlineHit) this.addSystem('info', 'Interrotto dall’utente.');
        } else this.addSystem('error', (err as Error).message);
      } finally {
        this.abortCtl = null;
        for (const [id, resolve] of [...this.approvals]) {
          this.approvals.delete(id);
          resolve('reject');
        }
        await this.flushSave(); // turn end / stop: the chat is on disk before the run is reported as finished
        this.state.running = false;
        this.state.phase = 'idle';
        this.refreshContext();
        this.emitState();
        if (this.queue.length > 0) queueMicrotask(() => void this.drainQueue());
      }
    })();
    this.current = run;
    void run.finally(() => {
      if (this.current === run) this.current = null;
    });
    return run;
  }

  /** `command` = one-shot mode command (/plan, /ask, ...): runs in that mode, then the state returns to code. */
  private runUser(text: string, o: TurnOptions, command: Mode | null = null): Promise<void> {
    return this.work(async () => {
      if (command) {
        this.state.mode = command;
        this.state.activeCommand = command;
        this.emitState();
      }
      try {
        const mode = this.state.mode;
        if (mode === 'plan') {
          this.state.planReady = false;
          this.opts.vault?.resetReadLog();
        }
        this.approvedPlanNote = null;
        const out = await this.turn(text, o);
        if (mode === 'plan' && !out.aborted && !out.failed && out.text) {
          this.state.lastPlan = out.text;
          this.planConsumed = false;
          this.state.planReady = true;
          await this.savePlanNote(out.text, text);
        }
      } finally {
        if (command) {
          this.state.mode = 'code';
          this.state.activeCommand = null;
        }
        this.emitState();
      }
    });
  }

  // ------------------------------------------------------------ goal loop
  private startGoal(goalText: string, note: GoalNoteSpec | null = null, deadline: number | null = null, extra: GoalStartExtra = {}): Promise<void> {
    return this.work(async (signal) => {
      const settings = this.opts.getSettings();
      this.goalDeadlineHit = false;
      const lessonMark = this.opts.vault?.lessonLogSize() ?? 0;
      const approvedPlanNote = this.approvedPlanNote; // a goal started right after an approved plan links to its note
      this.approvedPlanNote = null;
      this.state.mode = 'goal';
      this.state.activeCommand = 'goal';
      this.state.planReady = false;
      this.goalNote = note;
      this.commandLog = [];
      this.recentCommands = [];
      this.resetVerificationState();
      this.doneTodoTitles.clear();
      if (note && note.todos.length > 0) {
        this.state.todos = note.todos.slice(0, 50).map((title, i) => ({ id: `todo-${i + 1}`, title: title.slice(0, 200), status: 'pending' as const }));
      }
      const vaultPrompt = [goalText, ...(note?.todos ?? [])].join('\n').slice(0, 6000);
      let worktreePath: string | null = null;

      const root = this.opts.getRoot();
      if (settings.goalUseWorktree && root && (await this.opts.git.toplevel(root))) {
        const slug = slugify(goalText).slice(0, 30) || 'task';
        for (const name of [`goal-${slug}`, `goal-${slug}-${Date.now().toString(36).slice(-4)}`]) {
          try {
            const wt = await this.opts.git.createWorktree({ name });
            worktreePath = wt.path;
            this.addSystem('info', `Worktree isolato creato: ${wt.path} (branch ${wt.branch ?? '?'})`);
            break;
          } catch (err) {
            if (name.endsWith(slug)) continue;
            this.addSystem('warn', `Worktree non creato (${(err as Error).message}): il goal procede nella cartella corrente.`);
          }
        }
      }

      const goal = {
        text: goalText,
        cycle: 1,
        maxCycles: settings.goalMaxCycles,
        phase: 'working' as GoalPhase,
        worktreePath,
        startedAt: Date.now(),
        deadline,
        recoveries: 0,
        checkpointBranch: null as string | null,
        reportPath: null as string | null,
      };
      this.state.goal = goal;
      // Anchor the goal + its open requirements in working memory: they survive every compaction of the context.
      this.workingMemory.setGoalContract(goalText, this.state.todos);
      this.refreshContext(); // the /goal compaction threshold applies from the first state update
      this.emitState();

      let prompt = extra.resume
        ? `Riprendi il goal rimasto incompleto: stesso obiettivo, checklist già esistente, nessun lavoro da rifare.\n${buildGoalContinuePrompt(this.state.todos)}`
        : (extra.startPrompt ?? buildGoalStartPrompt());
      let displayText: string | undefined = extra.displayText ?? (note ? `/goal da nota: ${goalText.split('\n')[0].slice(0, 120)}` : `/goal ${goalText}`);
      let nextIsAudit = false;
      /** The next turn fixes the issues of a refused Fresh-Eyes audit: its GOAL_COMPLETE goes straight back to the auditor. */
      let nextIsAuditFix = false;
      let auditorRounds = 0;
      /** Why the last Fresh-Eyes round refused GOAL_COMPLETE (null once a round passes): guards the round limit. */
      let lastAuditBlockingReason: string | null = null;
      let finalPhase: GoalPhase = 'max_cycles';
      let finalReason = 'cicli esauriti';
      /** Audit / Fresh-Eyes outcome for the final report. */
      let verification: string | null = null;
      // ---- Night shift: bounded recovery, progress watch, deadline, git checkpoints
      const autoRecover = settings.goalAutoRecover !== false;
      const budget = new RecoveryBudget(this.opts.goalBackoffMs ? { connectionBackoffMs: this.opts.goalBackoffMs } : {});
      const watch = new GoalProgressWatch();
      let wrapUpSent = false;
      /** Night shift: the first GOAL_BLOCKED is challenged once instead of ending the night. */
      let blockedChallenged = false;
      const touchedAtStart = new Map(this.touched);
      const checkpoint = await this.setupGoalCheckpoint(settings, worktreePath, goalText);
      this.goalCheckpoint = checkpoint;
      goal.checkpointBranch = checkpoint.enabled ? checkpoint.branch : null;
      this.goalProgressAt = 0;
      this.goalProgressDone = -1;
      this.goalProgressWriter = () => this.writeGoalProgress({ goal, goalText, verification, checkpoint, touchedAtStart });
      // Shown after the first turn, so the very first chat message stays the user's prompt (undoPrompt rewinds to it).
      const startNotices: Array<[SystemMessage['level'], string]> = extra.notice ? [['info', extra.notice]] : [];
      if (checkpoint.enabled) {
        startNotices.push(['info', `Checkpoint git attivi sul branch ${checkpoint.branch}: un commit per ogni voce completata (nessun push, nessun cambio di branch automatico).`]);
      } else if (checkpoint.disabledReason && !/repository git|impostazioni|workspace aperto/.test(checkpoint.disabledReason)) {
        startNotices.push(['warn', `Checkpoint git disattivati: ${checkpoint.disabledReason}.`]);
      }
      let hardStopTimer: ReturnType<typeof setTimeout> | null = null;
      if (deadline != null) {
        startNotices.push(['info', `Scadenza impostata: ${new Date(deadline).toLocaleString('it-IT')}. Chiusura ordinata negli ultimi ${settings.goalWrapUpMinutes ?? 30} minuti.`]);
        hardStopTimer = setTimeout(() => {
          this.goalDeadlineHit = true;
          this.abortCtl?.abort();
        }, Math.max(0, deadline + HARD_STOP_GRACE_MS - Date.now()));
      }
      this.emitState();

      try {
        for (let cycle = 1; !goal.maxCycles || cycle <= goal.maxCycles; cycle++) {
          goal.cycle = cycle;
          if (hardStopDue(Date.now(), goal.deadline)) {
            this.goalDeadlineHit = true;
            finalPhase = 'stopped';
            finalReason = 'scadenza superata (oltre la tolleranza di 20 minuti)';
            break;
          }
          if (cycle > 1 && !wrapUpSent && wrapUpDue(Date.now(), goal.deadline, settings.goalWrapUpMinutes ?? 30)) {
            wrapUpSent = true;
            const minutesLeft = ((goal.deadline ?? Date.now()) - Date.now()) / 60_000;
            this.addSystem('warn', `Scadenza vicina (${Math.max(0, Math.round(minutesLeft))} min): fase di chiusura, niente nuove funzionalità.`);
            // A pending audit / audit fix already is the closing step: keep it.
            if (!nextIsAudit && !nextIsAuditFix) prompt = buildGoalWrapUpPrompt(this.state.todos, minutesLeft);
          }
          goal.phase = nextIsAudit ? 'audit' : 'working';
          this.emitState();
          if (cycle > 1) {
            const label = goal.maxCycles ? `Ciclo ${cycle}/${goal.maxCycles}` : `Ciclo ${cycle}`;
            this.addSystem('info', nextIsAudit ? `${label}: auto-audit obbligatorio di completamento` : label);
          }
          const wasAudit = nextIsAudit;
          const wasAuditFix = nextIsAuditFix;
          const out = await this.turn(prompt, { showUser: cycle === 1, displayText, cycle, audit: wasAudit || wasAuditFix, vaultPrompt });
          displayText = undefined;
          for (const [level, text] of startNotices.splice(0)) this.addSystem(level, text);
          await this.autosave();
          await this.flushGoalProgress(true);

          if (out.aborted) {
            finalPhase = 'stopped';
            finalReason = this.goalDeadlineHit ? 'scadenza raggiunta (oltre la tolleranza di 20 minuti): goal interrotto' : 'fermato dall’utente';
            break;
          }
          if (out.failed) {
            const failMsg = out.failureMessage ?? 'turno fallito';
            if (!autoRecover) {
              finalPhase = 'blocked';
              finalReason = failMsg;
              break;
            }
            if (wrapUpSent) {
              finalPhase = 'stopped';
              finalReason = `scadenza raggiunta durante la chiusura (ultimo errore: ${failMsg})`;
              break;
            }
            const failClass = classifyTurnFailure({ kind: out.failureKind, message: failMsg });
            if (!budget.canRecover(failClass)) {
              finalPhase = 'blocked';
              finalReason = `recuperi automatici esauriti (${budget.recoveries}): ${failMsg}`;
              break;
            }
            budget.recordRecovery(failClass);
            goal.recoveries = budget.recoveries;
            nextIsAudit = false; // the interrupted audit / audit fix is redone through the normal COMPLETE path
            nextIsAuditFix = false;
            if (failClass === 'connection') {
              this.addSystem('warn', `Recupero automatico ${budget.recoveries}: server Qwen4 non raggiungibile, attendo e riprovo (${failMsg}).`);
              this.emitState();
              const online = await this.waitForServer(budget.connectionBackoffMs, signal);
              if (signal.aborted) {
                finalPhase = 'stopped';
                finalReason = this.goalDeadlineHit ? 'scadenza raggiunta durante l’attesa del server' : 'fermato dall’utente';
                break;
              }
              if (!online) {
                finalPhase = 'blocked';
                finalReason = `server Qwen4 non tornato online dopo ${formatDuration(budget.connectionBackoffMs.reduce((a, b) => a + b, 0))} di tentativi`;
                break;
              }
              this.addSystem('info', 'Server Qwen4 di nuovo online: riprendo il goal.');
              prompt = `Il server LLM era temporaneamente offline ed è tornato disponibile: riprendi dal punto esatto in cui ti eri interrotto.\n${buildGoalContinuePrompt(this.state.todos)}`;
            } else {
              const what =
                out.failureKind === 'json'
                  ? 'argomenti JSON non validi nelle chiamate ai tool (usa JSON valido, contenuti brevi e modifiche chirurgiche con edit_file)'
                  : failMsg;
              this.addSystem('warn', `Recupero automatico ${budget.recoveries}: ${failMsg} Cambio strategia al prossimo ciclo.`);
              prompt = buildGoalRecoveryPrompt(this.state.todos, what);
            }
            this.emitState();
            continue;
          }
          // Progress signature of this working cycle (edited files/lines + done items + verifying commands).
          let verdict: ReturnType<GoalProgressWatch['observe']> = 'ok';
          if (!wasAudit && !wasAuditFix) {
            verdict = watch.observe(this.goalProgress());
            if (watch.cyclesWithoutChange === 0) budget.recordProgress();
          }
          if (out.text.includes(GOAL_BLOCKED)) {
            const why = stripGoalMarkers(out.text).replace(/\s+/g, ' ').slice(0, 300) || 'nessuna spiegazione';
            if (autoRecover && !blockedChallenged && !wrapUpSent) {
              blockedChallenged = true;
              nextIsAudit = false;
              nextIsAuditFix = false;
              this.addSystem('warn', 'Il modello ha dichiarato il goal bloccato: richiedo una verifica del blocco prima di fermare il lavoro.');
              prompt = buildGoalBlockedChallengePrompt(this.state.todos, why);
              this.emitState();
              continue;
            }
            finalPhase = 'blocked';
            finalReason = `il modello ha dichiarato il goal bloccato: ${why}`;
            break;
          }
          if (out.text.includes(GOAL_COMPLETE)) {
            if (wasAudit || wasAuditFix) {
              // Fresh-Eyes gate: deterministic stub scan + isolated read-only reviewer before accepting GOAL_COMPLETE.
              const gate = await this.freshEyesGate(goalText, auditorRounds + 1, signal, lastAuditBlockingReason);
              if (signal.aborted) {
                finalPhase = 'stopped';
                finalReason = this.goalDeadlineHit ? 'scadenza raggiunta durante la verifica finale' : 'fermato dall’utente';
                break;
              }
              if (gate.outcome === 'accept') {
                lastAuditBlockingReason = null;
                finalPhase = 'done';
                finalReason = 'obiettivo completato e verificato';
                verification = `Auto-audit e Fresh-Eyes superati (round ${auditorRounds + 1}).`;
                break;
              }
              if (gate.outcome === 'reject') {
                // Round limit reached with real blockers left: the goal is NOT complete, never report it as done.
                finalPhase = 'blocked';
                finalReason = `Fresh-Eyes: round esauriti (${AUDITOR_MAX_ROUNDS}) con problemi ancora aperti`;
                verification = `Fresh-Eyes NON superato dopo ${AUDITOR_MAX_ROUNDS} round: ${gate.reason}`.slice(0, 1500);
                break;
              }
              auditorRounds++;
              lastAuditBlockingReason = gate.reason;
              verification = `Fresh-Eyes round ${auditorRounds}: GOAL_COMPLETE rifiutato, correzioni in corso.`;
              nextIsAudit = false;
              nextIsAuditFix = true;
              prompt = gate.prompt;
              continue;
            }
            nextIsAudit = true;
            nextIsAuditFix = false;
            prompt = buildGoalAuditPrompt(await this.vaultAuditExtra());
            continue;
          }
          nextIsAudit = false; // an audit that did not conclude with COMPLETE must be repeated later
          nextIsAuditFix = false;
          if (wrapUpSent) {
            finalPhase = 'stopped';
            finalReason = 'scadenza raggiunta: chiusura ordinata eseguita, goal non completato';
            break;
          }
          if (autoRecover && verdict === 'dead') {
            finalPhase = 'blocked';
            finalReason = `nessun progresso per ${GoalProgressWatch.DEAD_AFTER} cicli (nessuna modifica, voce completata o verifica riuscita)`;
            break;
          }
          if (autoRecover && verdict === 'stalled') {
            if (!budget.canRecover('other')) {
              finalPhase = 'blocked';
              finalReason = `recuperi automatici esauriti (${budget.recoveries}) senza progressi`;
              break;
            }
            budget.recordRecovery('other');
            goal.recoveries = budget.recoveries;
            this.addSystem('warn', `Recupero automatico ${budget.recoveries}: nessun progresso negli ultimi ${watch.cyclesWithoutChange} cicli. Cambio strategia.`);
            prompt = buildGoalRecoveryPrompt(
              this.state.todos,
              `nessun progresso (file, checklist, verifiche) negli ultimi ${watch.cyclesWithoutChange} cicli: si gira a vuoto`,
            );
            continue;
          }
          prompt = buildGoalContinuePrompt(this.state.todos);
        }
      } catch (err) {
        finalPhase = 'blocked';
        finalReason = `errore interno: ${(err as Error).message}`;
        throw err;
      } finally {
        if (hardStopTimer) clearTimeout(hardStopTimer);
        goal.phase = signal.aborted && finalPhase === 'max_cycles' ? 'stopped' : finalPhase;
        if (goal.phase === 'stopped' && finalReason === 'cicli esauriti') finalReason = 'fermato dall’utente';
        await this.finishGoalCheckpoint(goal.phase);
        goal.checkpointBranch = checkpoint.enabled ? checkpoint.branch : null;
        this.goalCheckpoint = null;
        this.goalProgressWriter = null;
        this.workingMemory.clearGoalContract();
        this.refreshStateBlock();
        this.state.mode = 'code';
        this.state.activeCommand = null;
        this.goalNote = null;
        this.refreshContext();
        this.emitState();
        if (finalPhase === 'done') this.createDecisionDraft(goalText); // before the report, so the goal note can link the Decision
        try {
          await extra.onEnd?.(goal.phase, touchedAtStart);
        } catch (err) {
          this.addSystem('warn', `Chiusura del goal non completata: ${(err as Error).message}`);
        }
        await this.finishGoalReport({
          goal,
          goalText,
          phase: goal.phase,
          reason: finalReason,
          verification,
          checkpoint,
          touchedAtStart,
          signal,
          lessonMark,
          planNote: approvedPlanNote,
        });
      }
    });
  }

  // ------------------------------------------------------------ night shift (/goal non presidiato)
  /** Sums edited lines + files, done items and successful verifying commands: the per-cycle progress signature. */
  private goalProgress(): GoalProgress {
    let lines = 0;
    for (const t of this.touched.values()) lines += t.added + t.deleted;
    return {
      edited: this.touched.size + lines,
      done: this.state.todos.filter((t) => t.status === 'done').length,
      verified: this.commandLog.length,
    };
  }

  private async sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** One cheap probe of llama-server (`/health`, loopback only). */
  private async probeServer(signal: AbortSignal): Promise<boolean> {
    const base = this.opts.serverUrl().replace(/\/+$/, '');
    if (!isLoopbackUrl(base)) return false;
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS)]) });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Waits (abortable) through the backoff steps until the server answers; false when every step failed or the goal was stopped. */
  private async waitForServer(steps: readonly number[], signal: AbortSignal): Promise<boolean> {
    for (let i = 0; i < steps.length; i++) {
      if (signal.aborted) return false;
      this.addSystem('info', `Server non raggiungibile: nuovo tentativo tra ${Math.round(steps[i] / 1000)} s (${i + 1}/${steps.length}).`);
      await this.sleepAbortable(steps[i], signal);
      if (signal.aborted) return false;
      let online = false;
      try {
        online = this.opts.ensureServerOnline ? await this.opts.ensureServerOnline(SERVER_ONLINE_TIMEOUT_MS) : await this.probeServer(signal);
      } catch {
        online = false;
      }
      if (online) return true;
    }
    return false;
  }

  private async gitDirty(root: string): Promise<boolean> {
    const st = await this.opts.git.run(['status', '--porcelain'], root);
    if (st.code !== 0) throw new Error(`git status ha restituito il codice ${st.code}`);
    return st.stdout.trim().length > 0;
  }

  /** Creates the checkpoint branch (or reuses the goal worktree branch) when the workspace is a clean git repo. */
  private async setupGoalCheckpoint(settings: Settings, worktreePath: string | null, goalText: string): Promise<GoalCheckpointState> {
    const cp: GoalCheckpointState = {
      enabled: false,
      branch: null,
      commits: [],
      disabledReason: null,
      startCommit: null,
      committedDone: new Set(this.state.todos.filter((t) => t.status === 'done').map((t) => t.title)),
    };
    if (settings.goalCheckpointCommits === false) {
      cp.disabledReason = 'disattivati nelle impostazioni';
      return cp;
    }
    const root = this.opts.getRoot();
    if (!root) {
      cp.disabledReason = 'nessun workspace aperto';
      return cp;
    }
    try {
      if (!(await this.opts.git.toplevel(root))) {
        cp.disabledReason = 'il workspace non è un repository git';
        return cp;
      }
      const head = await this.opts.git.run(['rev-parse', 'HEAD'], root);
      if (head.code !== 0) {
        cp.disabledReason = 'il repository non ha ancora nessun commit';
        return cp;
      }
      await ensureReportsExcluded(root).catch(() => undefined); // keep reports out of `git status` / `add -A`
      if (await this.gitDirty(root)) {
        cp.disabledReason = 'albero di lavoro non pulito all’avvio';
        return cp;
      }
      cp.startCommit = head.stdout.trim();
      if (worktreePath) {
        const b = await this.opts.git.run(['symbolic-ref', '--short', '-q', 'HEAD'], root);
        cp.branch = b.code === 0 ? b.stdout.trim() || null : null;
      } else {
        const d = new Date();
        const p2 = (n: number) => String(n).padStart(2, '0');
        const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
        const slug = slugify(goalText).slice(0, 30).replace(/-$/, '') || 'task';
        const name = `cuck/goal-${slug}-${stamp}`;
        const res = await this.opts.git.run(['checkout', '-b', name], root, true);
        if (res.code !== 0) {
          cp.disabledReason = `creazione del branch ${name} non riuscita (${(res.stderr || res.stdout).trim().split(/\r?\n/).pop() ?? `codice ${res.code}`})`;
          return cp;
        }
        cp.branch = name;
      }
      cp.enabled = true;
    } catch (err) {
      cp.disabledReason = `errore git: ${(err as Error).message}`;
    }
    return cp;
  }

  /** Commits the tree when it is dirty. Any git error disables the checkpoints of this goal (never fails the goal). */
  private async checkpointCommit(message: string): Promise<void> {
    const cp = this.goalCheckpoint;
    const root = this.opts.getRoot();
    if (!cp?.enabled || !root) return;
    try {
      if (!(await this.gitDirty(root))) return;
      const res = await this.opts.git.commit(message.slice(0, 160), { all: true });
      cp.commits.push(`${res.hash} ${res.summary}`);
    } catch (err) {
      const msg = (err as Error).message;
      if (/Nessuna modifica/.test(msg)) return;
      cp.enabled = false;
      cp.disabledReason = `errore git durante il checkpoint (${msg.split(/\r?\n/)[0]})`;
      this.addSystem('warn', `Checkpoint git disattivati per questo goal: ${msg.split(/\r?\n/)[0]}`);
    }
  }

  /** After a tool round: every checklist item that just became done gets its own checkpoint commit. */
  private async checkpointDoneItems(): Promise<void> {
    const cp = this.goalCheckpoint;
    if (!cp?.enabled) return;
    const fresh = this.state.todos.filter((t) => t.status === 'done' && !cp.committedDone.has(t.title));
    if (fresh.length === 0) return;
    for (const t of fresh) cp.committedDone.add(t.title);
    await this.checkpointCommit(`goal: ✓ ${fresh.map((t) => t.title.replace(/\s+/g, ' ').trim()).join('; ')}`);
  }

  private async finishGoalCheckpoint(phase: GoalPhase): Promise<void> {
    await this.checkpointCommit(`goal: fine (${phase})`);
  }

  /** One short non-thinking call for the "RIEPILOGO DEL MODELLO" section; null on any error (server down, stopped, ...). */
  private async goalModelSummary(goalText: string, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return null;
    try {
      const todos = this.state.todos.map((t) => `- [${t.status}] ${t.title}`).join('\n') || '(nessuna checklist)';
      const result = await streamChat({
        baseUrl: this.opts.serverUrl(),
        model: this.opts.getModelAlias?.() ?? null,
        messages: [
          {
            role: 'system',
            content: 'Sei il cronista di un agente di coding autonomo. Scrivi in italiano, conciso e concreto, senza inventare nulla che non sia nei dati.',
          },
          {
            role: 'user',
            content: `Obiettivo: ${goalText.slice(0, 600)}\nChecklist finale:\n${todos}\nFile modificati: ${[...this.touched.keys()].slice(-15).join(', ') || 'nessuno'}\n\nScrivi 5-8 punti elenco brevi su cosa è stato fatto e cosa resta da fare.`,
          },
        ],
        thinking: false,
        nCtx: this.opts.getNCtx(),
        promptTokens: 0,
        maxTokens: 600,
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
      const text = splitThink(result.content).text.trim();
      return text || null;
    } catch {
      return null;
    }
  }

  /** Files changed since the goal started (line counts relative to the start). */
  private goalTouched(touchedAtStart: ReadonlyMap<string, { added: number; deleted: number }>): Array<{ file: string; added: number; deleted: number }> {
    return [...this.touched.entries()]
      .map(([file, s]) => {
        const prev = touchedAtStart.get(file) ?? { added: 0, deleted: 0 };
        return { file, added: s.added - prev.added, deleted: s.deleted - prev.deleted };
      })
      .filter((f) => f.added > 0 || f.deleted > 0 || !touchedAtStart.has(f.file));
  }

  private reportUnresolved(): string[] {
    return this.tracker.unresolved().map((f) => `${stripLeadingCd(f.command).slice(0, 120)} → ${f.signature.text.replace(/\s+/g, ' ').slice(0, 200)}`);
  }

  /**
   * Live report cadence: after every cycle (force) and, inside a cycle (one cycle can last an hour), after a tool round when
   * a checklist item got done or at most every GOAL_PROGRESS_INTERVAL_MS. No-op outside /goal.
   */
  private async flushGoalProgress(force: boolean): Promise<void> {
    const write = this.goalProgressWriter;
    if (!write) return;
    const done = this.state.todos.filter((t) => t.status === 'done').length;
    const now = Date.now();
    if (!force && done === this.goalProgressDone && now - this.goalProgressAt < GOAL_PROGRESS_INTERVAL_MS) return;
    this.goalProgressAt = now;
    this.goalProgressDone = done;
    await write();
  }

  /**
   * Crash-safe live report rewritten after every cycle (0 GPU, no git, no LLM): if the PC loses power or freezes at night,
   * the morning still finds the checklist, files, commands and checkpoints reached. Best effort: never stops the goal.
   */
  private async writeGoalProgress(o: {
    goal: NonNullable<AgentState['goal']>;
    goalText: string;
    verification: string | null;
    checkpoint: GoalCheckpointState;
    touchedAtStart: ReadonlyMap<string, { added: number; deleted: number }>;
  }): Promise<void> {
    const root = this.opts.getRoot();
    if (!root) return;
    try {
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const markdown = buildGoalReport({
        goal: o.goalText,
        phase: o.goal.phase === 'audit' ? 'audit' : 'working',
        reason: `ancora al lavoro all’ultimo aggiornamento (${hhmm}). Se leggi questo file e cuckCoDe non sta più lavorando, il goal si è interrotto prima della chiusura (PC spento, blocco o app chiusa): checkpoint git e stato qui sotto restano validi, rilancia /goal per proseguire.`,
        startedAt: o.goal.startedAt,
        endedAt: now.getTime(),
        cycles: o.goal.cycle,
        recoveries: o.goal.recoveries ?? 0,
        deadline: o.goal.deadline ?? null,
        todos: this.state.todos,
        diffStat: null,
        touched: this.goalTouched(o.touchedAtStart),
        commands: this.commandLog,
        verification: o.verification,
        unresolved: this.reportUnresolved(),
        checkpoint: { branch: o.checkpoint.branch, commits: o.checkpoint.commits, disabledReason: o.checkpoint.disabledReason },
        modelSummary: null,
      });
      await writeGoalProgressReport(root, markdown, o.goal.startedAt);
    } catch {
      /* best effort */
    }
  }

  /** Always writes the final report; a failure here is reported as a warning, never thrown. */
  private async finishGoalReport(o: {
    goal: NonNullable<AgentState['goal']>;
    goalText: string;
    phase: GoalPhase;
    reason: string;
    verification: string | null;
    checkpoint: GoalCheckpointState;
    touchedAtStart: ReadonlyMap<string, { added: number; deleted: number }>;
    signal: AbortSignal;
    /** Vault lesson log size at goal start: the Decisions/Fixes saved since then are linked from the goal note. */
    lessonMark: number;
    /** Vault path of the plan note this goal follows (approved plan), if any. */
    planNote: string | null;
  }): Promise<void> {
    try {
      const root = this.opts.getRoot();
      if (!root) return;
      const touched = this.goalTouched(o.touchedAtStart);
      let diffStat: string | null = null;
      if (o.checkpoint.startCommit) {
        const res = await this.opts.git.run(['diff', '--stat', o.checkpoint.startCommit], root).catch(() => null);
        diffStat = res && res.code === 0 ? res.stdout.trim() || null : null;
      }
      const summary = o.signal.aborted ? null : await this.goalModelSummary(o.goalText, o.signal);
      const now = new Date();
      const markdown = buildGoalReport({
        goal: o.goalText,
        phase: o.phase,
        reason: o.reason,
        startedAt: o.goal.startedAt,
        endedAt: now.getTime(),
        cycles: o.goal.cycle,
        recoveries: o.goal.recoveries ?? 0,
        deadline: o.goal.deadline ?? null,
        todos: this.state.todos,
        diffStat,
        touched,
        commands: this.commandLog,
        verification: o.verification,
        unresolved: this.reportUnresolved(),
        checkpoint: { branch: o.checkpoint.branch, commits: o.checkpoint.commits, disabledReason: o.checkpoint.disabledReason },
        modelSummary: summary,
      });
      const rel = await writeGoalReport(root, markdown, now);
      await removeGoalProgressReport(root, o.goal.startedAt).catch(() => undefined);
      o.goal.reportPath = rel;
      this.emitState();
      const notePath = await this.writeGoalNote({ ...o, root, markdown, reportRel: rel, now });
      this.addSystem('info', `Report salvato in ${rel}${notePath ? ` e nel vault (${notePath})` : ''}`);
      this.addSystem('info', markdown, notePath ?? undefined);
    } catch (err) {
      this.addSystem('warn', `Report finale non salvato: ${(err as Error).message}`);
    }
  }

  /** Copy of the goal report in `<vault>/_cuckCoDe/Goals/` with links to the project, plan and lesson notes. Best effort: null on any failure. */
  private async writeGoalNote(o: {
    root: string;
    markdown: string;
    reportRel: string;
    now: Date;
    goalText: string;
    phase: GoalPhase;
    lessonMark: number;
    planNote: string | null;
  }): Promise<string | null> {
    const vault = this.opts.vault;
    if (!vault?.isWritable()) return null;
    try {
      const lessons = (await vault.lessonsSavedSince(o.lessonMark)).filter((p) => /^_cuckCoDe\/(?:Decisions|Fixes)\//.test(p));
      const plans: string[] = [];
      for (const rel of [...planLinksIn(o.goalText), ...(o.planNote ? [o.planNote] : [])]) {
        if (!plans.includes(rel) && (await vault.readManagedNote(rel)) !== null) plans.push(rel); // only notes that exist
      }
      const content = buildGoalNote({
        reportMarkdown: o.markdown,
        phase: o.phase,
        project: this.projectName(),
        hub: this.opts.memory?.projectHubName(this.projectKey()) ?? undefined,
        reportPath: path.join(o.root, ...o.reportRel.split('/')),
        plans,
        lessons,
      });
      return await vault.createWorkNote('Goals', goalNoteBase(o.now, o.goalText), content);
    } catch {
      return null; // best effort: the workspace report is the source of truth
    }
  }

  // ------------------------------------------------------------ vault brain helpers
  private vaultActive(): boolean {
    return this.opts.vault?.isActive() ?? false;
  }

  private projectName(): string {
    const root = this.opts.getRoot();
    return root ? path.basename(root) || 'progetto' : 'progetto';
  }

  /** Computes the injection once per user turn; it lives in the system prompt (never accumulates in the history). */
  private async prepareVault(text: string, o: TurnOptions): Promise<void> {
    const vault = this.opts.vault;
    this.vaultText = '';
    if (!vault) return;
    try {
      await vault.ensureReady?.();
      if (!vault.isActive()) return;
      const res = await vault.prepareTurn({
        prompt: o.vaultPrompt ?? text,
        files: [...this.touched.keys()],
        modifyingCode: !modeMeta(this.state.mode).readOnly,
        specNotes: this.goalNote?.specNotes,
        pendingErrors: this.tracker.unresolved().map((f) => f.signature),
      });
      this.vaultText = res?.text ?? '';
    } catch {
      this.vaultText = ''; // the vault must never break a turn
    }
  }

  private async vaultAuditExtra() {
    const vault = this.opts.vault;
    if (!vault?.isActive()) return null;
    try {
      return await vault.auditChecklist([...this.touched.keys()]);
    } catch {
      return null;
    }
  }

  private createDecisionDraft(goalText: string): void {
    const files = [...this.touched.keys()];
    const verifications = [...new Set(this.commandLog)];
    if (this.opts.memory) {
      const filesPart = files.length ? ` File: ${files.slice(0, 6).join(', ')}.` : '';
      const cmdPart = verifications.length ? ` Verificato con: ${verifications.slice(-2).join('; ')}.` : '';
      const text = `Goal completato: ${goalText.replace(/\s+/g, ' ').trim().slice(0, 220)}.${filesPart}${cmdPart}`;
      void this.opts.memory
        .addFact({
          category: 'decision',
          text,
          scope: this.projectKey() ? 'project' : 'global',
          projectRoot: this.projectKey(),
          sourceChatId: this.chat.id,
          files,
          source: 'verified', // only reached with finalPhase === 'done': auto-audit + Fresh-Eyes gate accepted the goal
        })
        .catch(() => undefined);
      // the test/build commands of an accepted goal become the hub's "Come si verifica" (other commands are ignored)
      void this.opts.memory.recordVerifiedCommands(this.projectKey(), verifications).catch(() => false);
      this.workingMemory.recordLearnedFact('decision', text);
    }
    const vault = this.opts.vault;
    if (!vault?.isActive()) return;
    try {
      vault.addLesson(
        buildDecisionDraft({
          goal: goalText,
          todos: this.state.todos,
          files: [...this.touched.entries()].map(([file, s]) => ({ file, ...s })),
          verifications,
          project: this.projectName(),
          projectHub: this.opts.memory?.projectHubName(this.projectKey()) ?? undefined,
          linkNotes: vault.currentLinkNotes(),
        }),
      );
    } catch {
      /* write-back is best effort */
    }
  }

  /** failed -> fixed: persists the verified fix into long-term memory.json (always) and creates a Vault Fixes draft when Vault is active. */
  private async createFixDraft(fixed: FixedEvent, signal: AbortSignal): Promise<void> {
    const vault = this.opts.vault;
    const vaultActive = Boolean(vault?.isActive());
    const memory = this.opts.memory;
    if ((!vaultActive && !memory) || signal.aborted) return;
    let summary = fallbackFixSummary(fixed);
    if (vaultActive) {
      try {
        const r = await streamChat({
          baseUrl: this.opts.serverUrl(),
          model: this.opts.getModelAlias?.() ?? null,
          messages: buildFixSummaryRequest(fixed),
          thinking: false,
          nCtx: this.opts.getNCtx(),
          promptTokens: 0,
          maxTokens: 300,
          signal,
        });
        summary = parseFixSummary(splitThink(r.content).text) ?? summary;
      } catch (err) {
        if (isAbort(err, signal)) return;
      }
    }
    const editedFiles = fixed.edits.map((e) => e.file);
    if (memory) {
      try {
        const saved = await memory.recordVerifiedFix({
          errorKey: fixed.signature.key,
          errorSignature: fixed.signature.text,
          rootCause: summary.rootCause,
          verifiedFix: summary.verifiedFix,
          command: fixed.command,
          files: editedFiles,
          projectRoot: this.projectKey(),
          sourceChatId: this.chat.id,
        });
        this.workingMemory.recordLearnedFact('fix', saved.text);
        await memory.recordVerifiedCommands(this.projectKey(), [fixed.command]).catch(() => false);
      } catch {
        /* persistent memory write is best effort */
      }
    }
    if (!vaultActive || !vault) return;
    try {
      const root = this.opts.getRoot();
      const stack = [...new Set([...(root ? await detectStackTerms(root) : []), ...stackFromFiles(editedFiles)])];
      vault.addLesson(
        buildFixDraft({
          fixed,
          ...summary,
          project: this.projectName(),
          projectHub: this.opts.memory?.projectHubName(this.projectKey()) ?? undefined,
          stack,
          linkNotes: vault.currentLinkNotes(),
        }),
      );
    } catch {
      /* write-back is best effort */
    }
  }

  /** Ticks (in the dropped note) the todos that just became done, when the user enabled tickInNote. */
  private async tickDoneTodos(): Promise<void> {
    const vault = this.opts.vault;
    const tick = this.goalNote?.tick;
    if (!vault || !tick) return;
    for (const t of this.state.todos) {
      if (t.status !== 'done' || this.doneTodoTitles.has(t.id)) continue;
      this.doneTodoTitles.add(t.id);
      await vault.tickNoteItem(tick, t.title);
    }
  }

  private async autosave(): Promise<void> {
    const root = this.opts.getRoot();
    if (!root) return;
    await this.sessions.save(root, this.sessionPayload('autosave-goal')).catch(() => undefined);
  }

  private sessionPayload(name: string) {
    return {
      name,
      mode: this.state.mode,
      think: this.state.think,
      autoApprove: this.state.autoApprove,
      messages: this.messages,
      ui: this.ui,
      todos: this.state.todos,
      lastPlan: this.state.lastPlan,
      planNotePath: this.state.planNotePath ?? null,
      planNoteHash: this.state.planNoteHash ?? null,
      compactions: this.state.context.compactions,
      archive: this.archiveRefs,
    };
  }

  // ------------------------------------------------------------ one turn
  private async turn(userText: string, o: TurnOptions): Promise<TurnOutcome> {
    const signal = this.abortCtl?.signal ?? new AbortController().signal;
    this.messages = sanitizeHistoryForNextUser(this.messages);
    const prevTail = this.messages[this.messages.length - 1];
    const wasInterrupted = Boolean(
      prevTail && prevTail.role === 'assistant' && /^\[(?:Turno|Risposta) precedente interrott/i.test(prevTail.content),
    );
    const hadPriorWork = this.messages.length > 0 || this.state.todos.length > 0 || this.touched.size > 0 || this.workingMemory.hasEditedFiles();
    const uiId = o.showUser ? randomUUID() : undefined;
    if (o.showUser) this.editBaseline.clear(); // a new user prompt (or goal start) opens a new change set
    this.turnInstruction = userText;
    const turnLabel = o.cycle ? `ciclo ${o.cycle}${o.audit ? ' (audit / correzioni)' : ''}` : undefined;
    this.messages.push({ role: 'user', content: userText, ...(uiId ? { uiId } : {}), ...(turnLabel ? { turnLabel } : {}) });
    if (uiId) {
      this.addUi({ id: uiId, kind: 'user', ts: Date.now(), text: o.displayText ?? userText, mode: this.state.mode });
    }
    this.branch = await this.opts.git.branchLabel().catch(() => ({ branch: null, isWorktree: false }));
    this.projectMemory = loadProjectMemory(this.opts.getRoot()); // cheap stat + bounded read; the base prompt is rebuilt only if the signature changed
    if (o.showUser) {
      const rules = extractExplicitUserRules(userText);
      for (const r of rules) {
        this.workingMemory.recordConstraint(r.text);
        if (this.opts.memory) {
          try {
            const saved = await this.opts.memory.addFact({
              category: r.category,
              text: r.text,
              scope: r.scope,
              projectRoot: this.projectKey(),
              sourceChatId: this.chat.id,
              source: 'user', // explicit rule typed by the user
            });
            this.workingMemory.recordLearnedFact(saved.category, saved.text);
          } catch {
            /* best effort auto-memory */
          }
        }
      }
    }
    await this.prepareVault(userText, o);
    this.memoryRecallText =
      this.opts.memory?.buildTurnRecall(o.vaultPrompt ?? userText, this.projectKey(), this.chat.id, [...this.touched.keys()]) ?? '';
    // Snapshot working memory & resume directive once at turn start so the request prefix stays byte-identical across tool rounds (KV cache reuse).
    this.turnWorkingMemoryText = this.workingMemory.renderPromptBlock();
    this.turnTodosText = null; // checklist snapshot is taken by the first request of this turn

    this.turnResumeText =
      o.showUser && hadPriorWork && isContinueMessage(userText)
        ? buildResumeContext({
            todos: this.state.todos,
            hasEditedFiles: this.touched.size > 0 || this.workingMemory.hasEditedFiles(),
            wasInterrupted,
            goalText: this.activeGoal()?.text ?? null,
          })
        : '';

    const thinkInput: ThinkInput = {
      think: this.state.think,
      mode: this.state.mode,
      message: userText,
      goalCycle: o.cycle ?? null,
      isAudit: o.audit,
    };
    // Phase signals from the previous step of THIS turn: they pick deep vs lean thinking for the next generation.
    const step = { index: 0, afterCodeRead: false, afterFailure: false, afterTruncation: false };

    let finalText = '';
    let badJsonStreak = 0;
    let truncatedText = '';
    let stalledChunks = 0;
    let lastChunk = '';
    let lastFailure = '';
    let identicalFailures = 0;
    let duplicateReadStreak = 0;
    let hadTimeoutOnTurn = false;
    const touchedCodeFiles = new Set<string>();
    let verifiedAfterLastEdit = false;
    let lastCommandFailed = false;
    let verificationNudges = 0;
    let todoSyncNudges = 0;
    let stubNudges = 0;
    const readOnly = modeMeta(this.state.mode).readOnly;
    const turnToolState: TurnToolState = {
      readOnly,
      hasEditedCode: false,
      timedOutTargetsSinceEdit: new Set<string>(),
      seenReadCalls: new Map<string, number>(),
      probesSinceEdit: 0,
      lastCmdErrKey: '',
      sameCmdErrStreak: 0,
      progressSinceTodo: 0,
      todoUpdatedThisTurn: false,
      staleTodoNudges: 0,
      createTodoNudged: false,
    };
    try {
      for (;;) {
        if (signal.aborted) return { text: finalText, aborted: true, failed: false };
        if (await this.compact(false, signal)) {
          // After context compaction, earlier read outputs may have been archived, so allow one fresh re-read.
          turnToolState.seenReadCalls.clear();
        }

        const plan = decideStepThinking(
          { ...thinkInput, think: this.state.think },
          { step: step.index, afterCodeRead: step.afterCodeRead, afterFailure: step.afterFailure, afterTruncation: step.afterTruncation },
        );
        const thinking = plan.thinking && !stalledChunks;
        if (this.state.thinkActive !== thinking) {
          this.state.thinkActive = thinking;
          this.emitState();
        }
        const gen = await this.generate(thinking, signal, plan.maxTokens, thinking ? plan.reasoningBudget : undefined);
        step.index++;
        step.afterTruncation = gen.truncated;
        finalText = truncatedText + gen.text;
        if (gen.truncated) {
          stalledChunks = gen.loopChannel || !gen.text || gen.text === lastChunk ? stalledChunks + 1 : 0;
          if (stalledChunks >= 3) {
            throw new TurnLoopError(
              gen.loopReason === 'reasoning-cap'
                ? 'Il modello ha superato ripetutamente il limite di ragionamento senza produrre nuovi contenuti.'
                : gen.loopChannel
                  ? 'Il modello è entrato ripetutamente in loop senza produrre nuovi contenuti.'
                  : 'Il modello esaurisce i token senza produrre nuovi contenuti.',
            );
          }
          lastChunk = gen.text;
          truncatedText = finalText && !gen.loopChannel ? finalText + '\n' : '';
          this.messages.push({
            role: 'user',
            content: buildTruncationRecoveryPrompt({
              truncatedTool: gen.truncatedTool,
              truncatedInReasoning: gen.truncatedInReasoning,
              loopChannel: gen.loopChannel,
              loopReason: gen.loopReason,
            }),
          });
          continue;
        }
        truncatedText = '';
        lastChunk = '';
        stalledChunks = 0;
        if (gen.calls.length === 0) {
          // Anti-stub gate (deterministic, 0 GPU): placeholders the agent left in production code it touched this turn
          // block the closure of a coding turn (and of a /goal turn claiming GOAL_COMPLETE) with exact file:line hits.
          if (!readOnly && touchedCodeFiles.size > 0 && stubNudges < MAX_STUB_NUDGES && (this.state.mode !== 'goal' || finalText.includes(GOAL_COMPLETE))) {
            const hits = scanForStubs(this.opts.getRoot() ?? '', touchedCodeFiles, { baseline: this.editBaseline });
            if (hits.length > 0) {
              stubNudges++;
              step.afterCodeRead = false;
              step.afterFailure = true;
              this.addSystem('warn', `Segnaposto nel codice modificato: ${hits.length} (${hits.slice(0, 3).map((h) => `${h.file}:${h.line}`).join(', ')}). Chiusura bloccata finché non sono implementati.`);
              this.messages.push({ role: 'user', content: buildStubGatePrompt(hits) });
              continue;
            }
          }
          // Automatic verification gate: in coding modes, if code/script files were modified and never verified
          // after the last edit (or the last command failed), force one real test round before concluding.
          // Skip when a timeout occurred after the last edit to avoid re-entering interactive hang loops.
          if (
            !readOnly &&
            this.state.mode !== 'goal' &&
            touchedCodeFiles.size > 0 &&
            (!verifiedAfterLastEdit || lastCommandFailed) &&
            !hadTimeoutOnTurn &&
            verificationNudges < 1
          ) {
            verificationNudges++;
            step.afterCodeRead = false;
            step.afterFailure = lastCommandFailed;
            this.messages.push({ role: 'user', content: buildVerificationGatePrompt([...touchedCodeFiles], lastCommandFailed) });
            continue;
          }
          // Todo sync gate: if code was modified and verified while an existing checklist stayed untouched with open items,
          // force one quick update_todo sync before closing so the UI never stays stuck at 0/N.
          if (
            !readOnly &&
            this.state.mode !== 'goal' &&
            this.state.todos.length > 0 &&
            todoStats(this.state.todos).done < this.state.todos.length &&
            !turnToolState.todoUpdatedThisTurn &&
            touchedCodeFiles.size > 0 &&
            verifiedAfterLastEdit &&
            !lastCommandFailed &&
            !hadTimeoutOnTurn &&
            todoSyncNudges < 1
          ) {
            todoSyncNudges++;
            step.afterCodeRead = false;
            step.afterFailure = false;
            this.messages.push({ role: 'user', content: buildTodoSyncGatePrompt(this.state.todos) });
            continue;
          }
          return { text: finalText, aborted: false, failed: false };
        }

        let anyInvalid = false;
        const failures: string[] = [];
        let roundFailed = false;
        let roundReadCode = false;
        let roundEdited = false;
        let roundDuplicateReads = 0;
        for (let i = 0; i < gen.calls.length; i++) {
          if (signal.aborted) {
            for (const rest of gen.calls.slice(i)) this.pushToolResult(rest, 'Interrotto dall’utente prima dell’esecuzione.');
            return { text: finalText, aborted: true, failed: false };
          }
          if (gen.calls[i].error) anyInvalid = true;
          const outcome = await this.runTool(gen.calls[i], signal, turnToolState);
          if (outcome.failure != null) failures.push(outcome.semanticSig ?? `${gen.calls[i].name}:${outcome.failure}`);
          if (outcome.failure != null || outcome.syntaxErrors) roundFailed = true;
          if (outcome.readCode) roundReadCode = true;
          if (outcome.editedFile) roundEdited = true;
          if (outcome.duplicateRead) roundDuplicateReads++;
          if (outcome.invalidatedReads) turnToolState.seenReadCalls.clear();
          if (outcome.editedFile) {
            // Any file edit unlocks previously timed-out targets and resets probe/error streaks so the agent can test its fix.
            turnToolState.timedOutTargetsSinceEdit.clear();
            turnToolState.probesSinceEdit = 0;
            turnToolState.sameCmdErrStreak = 0;
            turnToolState.lastCmdErrKey = '';
            hadTimeoutOnTurn = false;
          }
          if (outcome.editedCodeFile) {
            touchedCodeFiles.add(outcome.editedCodeFile);
            turnToolState.hasEditedCode = true;
            verifiedAfterLastEdit = false;
          } else if (outcome.commandTimedOut) {
            hadTimeoutOnTurn = true;
            verifiedAfterLastEdit = false;
            lastCommandFailed = true;
          } else if (outcome.commandVerified === true) {
            verifiedAfterLastEdit = true;
            lastCommandFailed = false;
            hadTimeoutOnTurn = false;
          } else if (outcome.commandVerified === false) {
            verifiedAfterLastEdit = false;
            lastCommandFailed = true;
          }
        }
        if (this.goalCheckpoint?.enabled) await this.checkpointDoneItems();
        await this.flushGoalProgress(false);
        step.afterFailure = roundFailed;
        step.afterCodeRead = roundReadCode && !roundEdited;
        badJsonStreak = anyInvalid ? badJsonStreak + 1 : 0;
        if (badJsonStreak > MAX_JSON_RETRIES) {
          const jsonMsg = 'Il modello ha prodotto più volte argomenti JSON non validi: turno interrotto.';
          this.addSystem('error', jsonMsg);
          return { text: finalText, aborted: false, failed: true, failureKind: 'json', failureMessage: jsonMsg };
        }
        duplicateReadStreak = gen.calls.length > 0 && roundDuplicateReads === gen.calls.length ? duplicateReadStreak + 1 : 0;
        if (duplicateReadStreak >= 3) {
          throw new TurnLoopError('Il modello ha ripetuto le stesse chiamate in lettura senza fare progressi: turno interrotto.');
        }
        // Only hard-stop pure non-shell tool loops (e.g. reading the same missing file 3x in a row).
        // Never kill turns or overnight /goal runs over run_command timeouts or debugging errors: steer in-band instead.
        const hasShellCall = gen.calls.some((c) => c.name === 'run_command');
        const signature = !hasShellCall && failures.length === gen.calls.length ? JSON.stringify(failures) : '';
        identicalFailures = signature && signature === lastFailure ? identicalFailures + 1 : signature ? 1 : 0;
        lastFailure = signature;
        if (signature && identicalFailures >= 3) throw new TurnLoopError('Gli stessi tool hanno restituito lo stesso errore per tre tentativi consecutivi.');
      }
    } catch (err) {
      if (isAbort(err, signal)) return { text: finalText, aborted: true, failed: false };
      const message = (err as Error).message;
      this.addSystem('error', message);
      if (err instanceof LlmConnectionError) this.notice('error', message);
      // Other exceptions (HTTP 5xx, "fetch failed", ...) carry no kind: the goal loop classifies them from the message.
      const failureKind: TurnFailureKind | undefined = err instanceof LlmConnectionError ? 'connection' : err instanceof TurnLoopError ? 'loop' : undefined;
      return { text: finalText, aborted: false, failed: true, ...(failureKind ? { failureKind } : {}), failureMessage: message };
    }
  }

  private systemPrompt(vaultContext: string = this.vaultText, todos: readonly TodoItem[] = this.state.todos): string {
    return buildSystemPrompt({
      mode: this.state.mode,
      workspace: this.opts.getRoot() ?? '(accesso completo al PC)',
      branch: this.branch.branch,
      isWorktree: this.branch.isWorktree,
      todos,
      lastPlan: this.promptPlan(),
      vault: { active: this.vaultActive(), context: vaultContext },
      memory: this.opts.memory?.buildPromptBlock(this.projectKey(), this.chat.id) ?? null,
      projectMemory: this.projectMemory ? renderProjectMemoryBlock(this.projectMemory.file, this.projectMemory.text) : null,
      goal: this.activeGoal()?.text ?? null,
      goalNoteTodos: this.goalNote?.todos,
    });
  }

  /** The plan shown in the system prompt: dropped once its approved goal has ended (state and history keep it). */
  private promptPlan(): string | null {
    return this.planConsumed ? null : this.state.lastPlan;
  }

  /** After a reload: the plan counts as executed when `/approve` is the user's latest plan-related message. */
  private planConsumedIn(ui: readonly UiMessage[]): boolean {
    for (let i = ui.length - 1; i >= 0; i--) {
      const m = ui[i];
      if (m.kind !== 'user') continue;
      if (m.text === '/approve') return true;
      if (/^\/plan\b/.test(m.text)) return false;
    }
    return false;
  }

  private todosSignature(): string {
    return this.state.todos.map((t) => `${t.status}:${t.title}`).join('\n');
  }

  /**
   * Keeps messages[0] byte-for-byte stable across turns in the same mode/workspace/plan/goal so llama-server
   * reuses its KV cache instead of re-evaluating the entire prompt from token 0 on every follow-up message.
   * Per-turn vault deltas and live checklist updates are attached transiently to the latest user message.
   */
  private buildRequestMessages(): ChatMessage[] {
    return this.composeRequest(true);
  }

  /** `commit` = false is a pure estimate: it never freezes the base system prompt or the turn checklist snapshot. */
  private composeRequest(commit: boolean): ChatMessage[] {
    const key = [
      this.state.mode,
      this.opts.getRoot() ?? '',
      this.promptPlan() ?? '',
      this.goalNote?.todos?.join('|') ?? '',
      this.vaultActive() ? '1' : '0',
      this.projectMemory?.signature ?? '',
      this.activeGoal()?.text ?? '',
    ].join('\0');
    const todosSig = this.todosSignature();
    let basePrompt = this.baseSystemPrompt;
    let baseVault = this.baseVaultText;
    let baseTodosSig = this.baseTodosSig;
    if (basePrompt === null || key !== this.baseSystemKey) {
      baseVault = this.vaultText;
      baseTodosSig = todosSig;
      basePrompt = this.systemPrompt(baseVault, this.state.todos);
      if (commit) {
        this.baseVaultText = baseVault;
        this.baseTodosSig = baseTodosSig;
        this.baseSystemKey = key;
        this.baseSystemPrompt = basePrompt;
      }
    }
    const msgs: ChatMessage[] = [{ role: 'system', content: basePrompt }, ...this.messages];
    const extras: string[] = [];
    // Only the vault notes the system prompt does not already hold, capped (the full block used to be repeated every turn).
    const vaultDelta = diffVaultContext(this.vaultText, baseVault);
    if (vaultDelta) {
      extras.push(vaultDelta);
    }
    if (this.memoryRecallText) {
      extras.push(this.memoryRecallText);
    }
    if (this.turnWorkingMemoryText) {
      extras.push(this.turnWorkingMemoryText);
    }
    if (this.turnResumeText) {
      extras.push(this.turnResumeText);
    }
    let turnTodos = this.turnTodosText;
    if (turnTodos === null) {
      const st = todoStats(this.state.todos);
      turnTodos =
        todosSig && todosSig !== baseTodosSig
          ? [
              `Checklist a inizio turno (${st.done}/${st.total}; gli esiti di update_todo successivi sono più recenti):`,
              ...this.state.todos.map((t) => `- [${t.status}] ${t.title}`),
            ].join('\n')
          : '';
      if (commit) this.turnTodosText = turnTodos;
    }
    if (turnTodos) {
      extras.push(turnTodos);
    }
    if (extras.length > 0) {
      for (let i = msgs.length - 1; i >= 1; i--) {
        if (msgs[i].role === 'user') {
          msgs[i] = { ...msgs[i], content: `${msgs[i].content}\n\n${extras.join('\n\n')}` };
          break;
        }
      }
    }
    return msgs;
  }

  private nCtx(): number {
    return this.opts.getNCtx() ?? DEFAULT_NCTX;
  }

  /** Recomputes used/pct/threshold and the per-part breakdown with the same estimator (system + tool schemas, vault injection, user+assistant, tool results). */
  private refreshContext(): void {
    const max = this.nCtx();
    const cal = this.calibration;
    const request = this.composeRequest(false);
    const sys = estimateTokens([request[0]], cal);
    const sysNoVault = request[0].content.includes('<vault_context') ? estimateTokens([{ role: 'system', content: this.systemPrompt('') }], cal) : sys;
    const tools = estimateTokens(
      this.messages.filter((m) => m.role === 'tool'),
      cal,
    );
    const schemas = Math.round(this.toolSchemaTokens() * cal);
    const used = this.usedTokens();
    const vault = Math.max(0, sys - sysNoVault);
    const system = sysNoVault + schemas;
    const ctx = this.state.context;
    ctx.max = max;
    ctx.used = used;
    ctx.pct = Math.min(100, Math.round((used / max) * 100));
    ctx.threshold = this.compactThreshold();
    // history = everything else (user/assistant messages and the per-turn extras on the last user message)
    ctx.breakdown = { system, vault, history: Math.max(0, used - system - vault - tools), tools };
  }

  private async generate(
    thinking: boolean,
    signal: AbortSignal,
    maxTokens?: number,
    reasoningBudget?: number,
  ): Promise<{
    text: string;
    calls: ParsedToolCall[];
    truncated: boolean;
    truncatedTool: TruncatedToolInfo | null;
    truncatedInReasoning: boolean;
    loopChannel: LoopChannel | null;
    loopReason: LoopReason | null;
  }> {
    const readOnly = modeMeta(this.state.mode).readOnly;
    const request: ChatMessage[] = this.buildRequestMessages();
    const rawEstimate = estimateTokens(request, 1) + this.toolSchemaTokens();
    let msg: AssistantMessage | null = null;
    const ensureUi = (): AssistantMessage => {
      if (!msg) {
        msg = { id: randomUUID(), kind: 'assistant', ts: Date.now(), text: '', reasoning: '', streaming: true, thinking, tokPerSec: null };
        this.addUi(msg);
      }
      return msg;
    };
    this.setPhase(thinking ? 'thinking' : 'generating');

    let result;
    try {
      result = await streamChat({
        baseUrl: this.opts.serverUrl(),
        model: this.opts.getModelAlias?.() ?? null,
        messages: request,
        tools: getToolSchemas(readOnly, { vault: this.vaultActive(), memory: Boolean(this.opts.memory) }),
        thinking,
        nCtx: this.opts.getNCtx(),
        promptTokens: Math.round(rawEstimate * this.calibration),
        maxTokens,
        reasoningBudget,
        reasoningEffort: this.opts.getSettings().reasoningEffort,
        signal,
        onDelta: (d) => {
          const m = ensureUi();
          if (d.text) {
            m.text += d.text;
            this.setPhase('generating');
          }
          if (d.reasoning) {
            m.reasoning += d.reasoning;
            this.setPhase('thinking');
          }
          this.opts.emit({ type: 'message:delta', id: m.id, text: d.text, reasoning: d.reasoning });
        },
        onStats: (s) => {
          this.state.tokPerSec = Math.round(s.tokPerSec * 10) / 10;
          this.opts.emit({ type: 'stats', tokPerSec: this.state.tokPerSec, completionTokens: s.completionTokens, promptTokens: this.lastPromptTokens });
        },
      });
    } catch (err) {
      if (msg) this.updateUi((msg as AssistantMessage).id, { streaming: false });
      throw err;
    }

    if (result.usage?.prompt_tokens) {
      this.lastPromptTokens = result.usage.prompt_tokens;
      this.calibration = calibrationFrom(result.usage.prompt_tokens, rawEstimate);
    }
    this.state.tokPerSec = Math.round(result.tokPerSec * 10) / 10;

    const split = splitThink(result.content);
    const reasoning = [result.reasoning.trim(), split.reasoning].filter(Boolean).join('\n').trim();
    const extracted = normalizeToolCalls(result.toolCalls, split.text);
    const loopChannel = result.loopChannel ?? null;
    const rawReasoningChars = result.reasoning.length + split.reasoning.length;
    const loopReason: LoopReason | null =
      loopChannel === 'reasoning' && rawReasoningChars >= REASONING_CAP_CHARS - 64
        ? 'reasoning-cap'
        : loopChannel
          ? 'tail-cycle'
          : null;
    const truncated = result.finishReason === 'length' || result.finishReason === 'loop';
    // A repaired JSON prefix can look valid even though its arguments are incomplete.
    const calls = truncated ? [] : extracted.calls;
    const truncatedTool = truncated ? detectTruncatedTool(result.toolCalls, extracted.calls, split.text) : null;
    const truncatedInReasoning = truncated && !truncatedTool && !extracted.cleanedText && reasoning.length > 0;
    const visible = stripGoalMarkers(extracted.cleanedText);

    if (msg) {
      this.updateUi((msg as AssistantMessage).id, { text: visible, reasoning, streaming: false, tokPerSec: this.state.tokPerSec });
    } else if (visible || reasoning) {
      const m = ensureUi();
      m.text = visible;
      m.reasoning = reasoning;
      this.updateUi(m.id, { text: visible, reasoning, streaming: false, tokPerSec: this.state.tokPerSec });
    } else if (!truncated && calls.length === 0) {
      this.addSystem('warn', 'Il modello ha restituito una risposta vuota.');
    }

    const assistantContent = truncated
      ? buildTruncatedAssistantContent({ cleanedText: extracted.cleanedText, reasoning, loopChannel, loopReason })
      : extracted.cleanedText;
    const assistant: ChatMessage = { role: 'assistant', content: assistantContent };
    if (calls.length > 0) {
      assistant.tool_calls = calls.map(toWireToolCall);
      // Interleaved thinking: the hypothesis behind these calls stays visible to the model for the rest of THIS turn
      // (stripped by sanitizeHistoryForNextUser when the next user turn starts). Capped HERE, once: a /goal cycle is
      // one long turn and Qwen4 at effort high thinks up to ~12k tokens per step, so full reasoning filled the 32k
      // window and caused a compaction every minute (measured: 60 compactions, 142 re-reads in 90 min). Capping at
      // append time edits only the message just generated, which keeps the KV-cache prefix reusable.
      if (reasoning) assistant.reasoning_content = truncateMiddle(reasoning, KEPT_REASONING_MAX_CHARS);
    }
    this.messages.push(assistant);
    this.refreshContext();
    this.emitState();
    return { text: extracted.cleanedText, calls, truncated, truncatedTool, truncatedInReasoning, loopChannel, loopReason };
  }

  // ------------------------------------------------------------ tools
  private pushToolResult(call: ParsedToolCall, output: string): void {
    this.messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: wrapUntrusted(output) });
  }

  private async runTool(
    call: ParsedToolCall,
    signal: AbortSignal,
    turnState: TurnToolState,
  ): Promise<{
    failure: string | null;
    semanticSig?: string;
    editedFile?: string;
    editedCodeFile?: string;
    commandVerified?: boolean;
    commandTimedOut?: boolean;
    commandTarget?: string;
    /** read_file on a code file or an explorer report: the next step is likely an edit (deep thinking). */
    readCode?: boolean;
    /** The automatic syntax diagnostics of edit_file/write_file found errors. */
    syntaxErrors?: boolean;
    /** Pure read-only call skipped at 0 ms because the identical call already succeeded with unchanged state. */
    duplicateRead?: boolean;
    /** Workspace or command state changed, invalidating cached read-call deduplication. */
    invalidatedReads?: boolean;
  }> {
    const settings = this.opts.getSettings();
    const mode = this.state.mode;
    const readOnly = modeMeta(mode).readOnly;
    const root = this.opts.getRoot();
    const args = call.error ? {} : coerceArgs(call.name, call.args);
    const known = isKnownTool(call.name);
    const mutating = known && !call.error ? isMutatingCall(call.name, args) : false;
    const { title, filePath } = describeCall(call.name, args, root);
    const card: ToolMessage = {
      id: randomUUID(),
      kind: 'tool',
      ts: Date.now(),
      tool: call.name,
      title,
      args,
      status: 'running',
      output: '',
      durationMs: null,
      mutating,
      filePath,
    };
    const finishEarly = (status: ToolMessage['status'], output: string) => {
      card.status = status;
      card.output = truncateMiddle(output, TOOL_PREVIEW_CHARS);
      this.addUi(card);
      this.pushToolResult(call, output);
      return { failure: output, semanticSig: semanticFailureSignature(call.name, args, output, false) };
    };

    if (call.error) return finishEarly('error', call.error);
    const vaultOn = this.vaultActive();
    const memoryOn = Boolean(this.opts.memory);
    if (!known) {
      return finishEarly('error', `Tool sconosciuto: ${call.name}. Tool validi: ${toolNames(readOnly, { vault: vaultOn, memory: memoryOn }).join(', ')}.`);
    }
    if (VAULT_TOOLS.includes(call.name) && !vaultOn) {
      return finishEarly('error', 'Vault Brain non attivo: nessun vault collegato (usa i tool del workspace).');
    }
    if (MEMORY_TOOLS.includes(call.name) && !memoryOn) {
      return finishEarly('error', 'Memoria persistente non attiva.');
    }
    if (!toolNames(readOnly, { vault: vaultOn, memory: memoryOn }).includes(call.name)) {
      return finishEarly(
        'blocked',
        `Il tool ${call.name} non è consentito in modalità sola lettura (${mode}). Tool validi: ${toolNames(readOnly, { vault: vaultOn, memory: memoryOn }).join(', ')}.`,
      );
    }

    const command = call.name === 'run_command' ? String(args.command ?? '') : '';
    if (call.name === 'run_command' && readOnly && mutating) {
      return finishEarly('blocked', `Comando non consentito in modalità sola lettura (${mode}): sono ammessi solo comandi che non modificano nulla.`);
    }

    // Soft 0 ms short-circuit: if this exact script/target already timed out and no file was modified since,
    // skip hanging again without aborting the turn and steer the model straight to inspecting/editing code.
    if (call.name === 'run_command') {
      const target = normalizeCommandTarget(command);
      if (target && turnState.timedOutTargetsSinceEdit.has(target)) {
        const msg = [
          '[COMANDO SALTATO (0 ms) — GIÀ IN TIMEOUT SENZA MODIFICHE]',
          `Il target «${target}» è già andato in timeout e non hai ancora modificato nessun file.`,
          `NON rilanciare «${target}» (né cambiare timeout_sec o wrapper): analizza i file già letti, individua la causa reale del problema e applica ORA la modifica concreta con \`edit_file\` o \`write_file\`.`,
          'Appena modifichi un file, il target tornerà eseguibile per la verifica.',
        ].join('\n');
        card.durationMs = 0;
        const early = finishEarly('error', msg);
        return { ...early, commandVerified: false, commandTimedOut: false, commandTarget: target };
      }
    }

    // Soft 0 ms short-circuit: break few-shot copying loops where the model repeats the exact same read-only
    // tool call (e.g. search_files / read_file) with unchanged files and gets trapped emitting it forever.
    const readCallKey = !mutating && REPEAT_GUARD_READ_TOOLS.has(call.name) ? canonicalReadCallKey(call.name, args) : null;
    if (readCallKey && turnState.seenReadCalls.has(readCallKey)) {
      const seenCount = (turnState.seenReadCalls.get(readCallKey) ?? 1) + 1;
      turnState.seenReadCalls.set(readCallKey, seenCount);
      const msg = turnState.readOnly
        ? [
            '[LETTURA GIÀ ESEGUITA (0 ms) — NON RIPETERE]',
            `Hai già chiamato \`${call.name}\` con questi identici argomenti in questo turno (${seenCount}ª volta): il risultato è già nei messaggi qui sopra.`,
            'NON ripetere questa chiamata: usa i dati già raccolti per ispezionare un file/pattern diverso oppure scrivi la risposta finale.',
          ].join('\n')
        : [
            '[LETTURA GIÀ ESEGUITA (0 ms) — LOOP INTERROTTO]',
            `Hai già chiamato \`${call.name}\` con questi identici argomenti in questo turno (${seenCount}ª volta) e nessun file è cambiato nel frattempo: il risultato è già nei messaggi qui sopra.`,
            'NON ripetere questa chiamata: ragiona nel <think> sui dati già ottenuti e fai ORA il passo successivo concreto (modifica il file con `edit_file`/`write_file`, esegui la build/test con `run_command`, oppure leggi/cerca un file o pattern DIVERSO).',
          ].join('\n');
      card.durationMs = 0;
      const early = finishEarly('error', msg);
      return { ...early, duplicateRead: true };
    }

    const effectiveRoot = root ?? os.homedir();
    const goalAuto =
      (mode === 'goal' || mode === 'no-question') &&
      settings.goalAutoApprove &&
      (call.name === 'run_command' ? isAllowlistedBuildCommand(command, effectiveRoot) : call.name === 'write_file' || call.name === 'edit_file');
    const autoOk = this.state.autoApprove || this.state.sessionApproved || goalAuto;
    const needsApproval = mutating && !autoOk;
    if (needsApproval) {
      card.status = 'pending_approval';
      this.addUi(card);
      this.setPhase('awaiting_approval');
      const decision = await this.waitApproval(card.id, signal);
      if (decision === 'reject' || signal.aborted) {
        this.updateUi(card.id, { status: 'rejected', output: 'L’utente ha rifiutato questa azione.' });
        this.pushToolResult(call, 'L’utente ha rifiutato questa azione.');
        return { failure: 'L’utente ha rifiutato questa azione.' };
      }
      if (decision === 'approve_session') {
        this.state.sessionApproved = true;
        this.emitState();
      }
      this.updateUi(card.id, { status: 'running' });
    } else {
      this.addUi(card);
    }

    if (!readOnly && (call.name === 'edit_file' || call.name === 'write_file')) this.snapshotBaseline(filePath ?? String(args.path ?? ''), root);
    this.setPhase('tool');
    const started = Date.now();
    const res = await executeTool(call.name, args, {
      root: root ?? '',
      mode,
      settings,
      signal,
      git: this.opts.git,
      vault: this.opts.vault,
      memory: this.opts.memory,
      projectRoot: this.projectKey(),
      chatId: this.chat.id,
      project: this.projectName(),
      idleTimeoutMs: this.opts.commandIdleTimeoutMs,
      getTodos: () => this.state.todos,
      setTodos: (items: TodoItem[]) => {
        this.state.todos = items;
        this.chat.dirty = true;
        this.emitState();
        this.scheduleSave();
      },
      explore: (question: string) => this.runExplore(question, signal, card.id),
    });
    const durationMs = Date.now() - started;
    let output = res.output;

    let editedFile: string | undefined;
    let editedCodeFile: string | undefined;
    let commandVerified: boolean | undefined;
    let commandTimedOut = false;
    let commandTarget: string | undefined;
    let readCode = false;
    let syntaxErrors = false;
    if (call.name === 'run_command') {
      commandTarget = normalizeCommandTarget(command);
      turnState.probesSinceEdit++;
      // Build/test outcomes for the Fresh-Eyes Auditor: read-only probes are skipped unless they failed.
      if (res.status !== 'done' || !isReadOnlyCommand(command)) {
        this.recordCommandForAudit(command, res.status === 'done', Boolean(res.timedOut), res.output);
      }
      if (res.timedOut) {
        // Never prepend ANTI_SIMPLIFY_ERROR_HINT on timeouts: tools.ts already includes [DIAGNOSI TIMEOUT / BLOCCO INTERATTIVO].
        commandTimedOut = true;
        commandVerified = false;
        if (commandTarget) turnState.timedOutTargetsSinceEdit.add(commandTarget);
        if (!turnState.readOnly && turnState.probesSinceEdit >= 3) {
          output = `${output}\n\n[PASSA ALLE MODIFICHE REALI]\nHai già lanciato ${turnState.probesSinceEdit} comandi shell senza modificare nessun file. Smetti di fare probe su codice ancora rotto: analizza le righe già lette e applica ORA la correzione reale con \`edit_file\` o \`write_file\`, poi verifica il codice corretto.`;
        }
      } else if (res.status === 'error' && res.exitCode !== undefined && res.exitCode !== null && res.exitCode !== 0) {
        // Error memory: check Vault first, then persistent memory.json fixes (works even without Vault).
        const vaultHit = this.opts.vault?.lookupErrorOutput(res.output) ?? null;
        const memHit = !vaultHit ? (this.opts.memory?.lookupErrorOutput(res.output, this.projectKey()) ?? null) : null;
        const errKey = extractNormalizedErrorKey(res.output);
        if (errKey && errKey !== 'unknown' && errKey !== 'exitcode: <n>') {
          turnState.sameCmdErrStreak = errKey === turnState.lastCmdErrKey ? turnState.sameCmdErrStreak + 1 : 1;
          turnState.lastCmdErrKey = errKey;
        }
        const errHint = !turnState.readOnly && !turnState.hasEditedCode ? ANTI_SIMPLIFY_PRE_EDIT_HINT : ANTI_SIMPLIFY_ERROR_HINT;
        const steerNotes: string[] = [];
        if (!turnState.readOnly && turnState.sameCmdErrStreak >= 2) {
          steerNotes.push(
            `[CAMBIA STRATEGIA — STESSO ERRORE RIPETUTO (${turnState.sameCmdErrStreak}x): «${turnState.lastCmdErrKey}»]\nNon ripetere lo stesso comando o sintassi rotta: leggi il file sorgente con \`read_file\`, correggi direttamente il bug reale con \`edit_file\`/\`write_file\` e poi esegui un test pulito.`,
          );
        } else if (!turnState.readOnly && turnState.probesSinceEdit >= 3) {
          steerNotes.push(
            `[PASSA ALLE MODIFICHE REALI]\nHai già lanciato ${turnState.probesSinceEdit} comandi shell senza modificare codice. Smetti di lanciare probe esplorativi: applica ORA la modifica reale con \`edit_file\` o \`write_file\`, poi fai 1 verifica mirata.`,
          );
        }
        output = [vaultHit ? vaultHit.text : memHit ? memHit.text : '', errHint, res.output, ...steerNotes].filter(Boolean).join('\n\n');
        this.tracker.recordFailure(command, res.output);
        this.workingMemory.recordCommandFailure(command, res.output);
        commandVerified = false;
      } else if (res.status === 'done') {
        if (!isReadOnlyCommand(command)) {
          this.commandLog.push(command.replace(/\s+/g, ' ').trim().slice(0, 200));
          this.workingMemory.recordCommandSuccess(command);
          turnState.progressSinceTodo++;
        }
        const fixed = this.tracker.recordSuccess(command, res.output);
        if (fixed) await this.createFixDraft(fixed, signal);
        turnState.sameCmdErrStreak = 0;
        turnState.lastCmdErrKey = '';
        if (commandTarget) turnState.timedOutTargetsSinceEdit.delete(commandTarget);
        if (!turnState.readOnly && !turnState.hasEditedCode && turnState.probesSinceEdit >= 3) {
          output = `${output}\n\n[PASSA ALLE MODIFICHE REALI]\nHai già eseguito ${turnState.probesSinceEdit} comandi shell senza ancora modificare nessuna riga di codice. Hai già informazioni sufficienti: smetti di fare probe esplorativi su codice rotto e applica ORA la modifica concreta con \`edit_file\` o \`write_file\`, poi esegui 1 verifica mirata.`;
        }
        commandVerified = true;
      } else if (res.status === 'error') {
        commandVerified = false;
      }
    } else if ((call.name === 'edit_file' || call.name === 'write_file') && res.status === 'done') {
      const file = card.filePath ?? String(args.path ?? '');
      const added = res.diff?.added ?? 0;
      const deleted = res.diff?.deleted ?? 0;
      this.tracker.recordEdit(file, added, deleted);
      this.workingMemory.recordEdit(file, added, deleted);
      this.fileEditSeq.set(file.replace(/\\/g, '/').trim(), ++this.editSeq);
      const prev = this.touched.get(file) ?? { added: 0, deleted: 0 };
      this.touched.set(file, { added: prev.added + added, deleted: prev.deleted + deleted });
      editedFile = file;
      if (isCodeFilePath(file)) editedCodeFile = file;
      syntaxErrors = res.syntax?.status === 'errors';
      turnState.progressSinceTodo++;
    } else if (call.name === 'update_todo' && res.status === 'done') {
      turnState.progressSinceTodo = 0;
      turnState.todoUpdatedThisTurn = true;
      if (this.state.goal && (this.state.goal.phase === 'working' || this.state.goal.phase === 'audit')) {
        this.workingMemory.setGoalContract(this.state.goal.text, this.state.todos);
      }
    } else if (call.name === 'memory_save' && res.status === 'done') {
      const txt = typeof args.text === 'string' ? args.text : '';
      const cat = typeof args.category === 'string' ? (args.category as import('../../shared/types').MemoryCategory) : 'fact';
      if (txt) this.workingMemory.recordLearnedFact(cat, txt);
    } else if (res.status === 'done' && (call.name === 'delegate_explore' || (call.name === 'read_file' && isCodeFilePath(String(args.path ?? ''))))) {
      readCode = true;
    }

    if (!turnState.readOnly && res.status === 'done' && (call.name === 'edit_file' || call.name === 'write_file' || call.name === 'run_command')) {
      if (this.state.todos.length > 0 && todoStats(this.state.todos).done < this.state.todos.length && turnState.progressSinceTodo >= 3 && turnState.staleTodoNudges < 2) {
        const nudge = buildStaleTodoNudge(this.state.todos, turnState.progressSinceTodo);
        if (nudge) {
          output = `${output}\n\n${nudge}`;
          turnState.progressSinceTodo = 0;
          turnState.staleTodoNudges++;
        }
      } else if (this.state.todos.length === 0 && turnState.progressSinceTodo >= 4 && !turnState.createTodoNudged) {
        output = `${output}\n\n${buildCreateTodoNudge(turnState.progressSinceTodo)}`;
        turnState.createTodoNudged = true;
      }
    }

    if (readCallKey && res.status === 'done') turnState.seenReadCalls.set(readCallKey, 1);
    const invalidatedReads =
      Boolean(editedFile) || (mutating && res.status === 'done') || (call.name === 'run_command' && !isReadOnlyCommand(command));

    this.updateUi(card.id, {
      status: res.status,
      output: truncateMiddle(output, TOOL_PREVIEW_CHARS),
      durationMs,
      ...(res.diff !== undefined ? { diff: res.diff } : {}),
    });
    this.pushToolResult(call, output);
    if (mutating && res.status !== 'blocked') this.opts.onWorkspaceChanged();
    if (call.name === 'update_todo' && res.status === 'done') await this.tickDoneTodos();
    const failure = res.status === 'done' ? null : res.output;
    return {
      failure,
      semanticSig: failure != null ? semanticFailureSignature(call.name, args, failure, commandTimedOut) : undefined,
      editedFile,
      editedCodeFile,
      commandVerified,
      commandTimedOut,
      commandTarget,
      readCode,
      syntaxErrors,
      invalidatedReads,
    };
  }

  /**
   * delegate_explore: isolated read-only sub-agent. It runs serially on the same llama-server slot (-np 1), shares the
   * turn's AbortSignal (/stop interrupts it at once) and streams its progress into the existing tool card; only the
   * compact report reaches the main conversation.
   */
  private async runExplore(question: string, signal: AbortSignal, cardId: string): Promise<ToolResult> {
    const progress: string[] = [];
    try {
      const r = await runExplorer({
        question,
        baseUrl: this.opts.serverUrl(),
        model: this.opts.getModelAlias?.() ?? null,
        nCtx: this.opts.getNCtx(),
        root: this.opts.getRoot() ?? '',
        settings: this.opts.getSettings(),
        git: this.opts.git,
        vault: this.opts.vault,
        think: this.state.think,
        signal,
        onProgress: (p) => {
          progress.push(`Esploratore · passo ${p.step}/${p.maxSteps}${p.tool ? ` · ${p.tool}${p.detail ? ` ${p.detail}` : ''}` : ''}`);
          this.updateUi(cardId, { output: truncateMiddle(progress.join('\n'), TOOL_PREVIEW_CHARS) });
        },
      });
      const failed = r.stopReason === 'error';
      return { ok: !failed, status: failed ? 'error' : 'done', output: formatExplorerResult(r) };
    } catch (err) {
      if (isAbort(err, signal)) return { ok: false, status: 'error', output: 'Esplorazione interrotta dall’utente.' };
      return { ok: false, status: 'error', output: `Errore dell’esploratore: ${(err as Error).message}` };
    }
  }

  // ------------------------------------------------------------ fresh-eyes audit & anti-stub helpers
  private resolveWorkspacePath(file: string, root: string | null = this.opts.getRoot()): string {
    return path.isAbsolute(file) ? file : path.join(root ?? '', file);
  }

  private readTextOrNull(abs: string): string | null {
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > BASELINE_MAX_BYTES) return null;
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  }

  /** Records a file's content before its FIRST edit of the current change set (null when it did not exist yet). */
  private snapshotBaseline(file: string, root: string | null): void {
    if (!file || this.editBaseline.has(file)) return;
    this.editBaseline.set(file, this.readTextOrNull(this.resolveWorkspacePath(file, root)));
  }

  private recordCommandForAudit(command: string, ok: boolean, timedOut: boolean, output: string): void {
    const cmd = command.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!cmd) return;
    const tail = output.length > 900 ? output.slice(-900) : output;
    this.recentCommands.push({ command: cmd, ok, timedOut, tail });
    this.lastVerification = { command: cmd, ok, timedOut, tail, editSeq: this.editSeq };
    if (this.recentCommands.length > AUDIT_COMMANDS_KEPT) this.recentCommands.splice(0, this.recentCommands.length - AUDIT_COMMANDS_KEPT);
  }

  /** Exact diff of the current change set: baseline snapshot vs disk (works outside git), git diff as fallback. */
  private async buildAuditDiff(files: readonly string[]): Promise<string> {
    const parts: string[] = [];
    for (const file of files.slice(0, AUDIT_DIFF_MAX_FILES)) {
      const before = this.editBaseline.get(file);
      const after = this.readTextOrNull(this.resolveWorkspacePath(file));
      if (before !== undefined && after !== null) {
        if (before === after) continue;
        const d = lineDiff(before ?? '', after, 400);
        const body = d.hunks
          .map((h) => [h.header, ...h.lines.map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)].join('\n'))
          .join('\n');
        parts.push(`--- a/${file}${before === null ? ' (nuovo file)' : ''}\n+++ b/${file}\n${body}${d.truncated ? '\n[… diff troncato …]' : ''}`);
        continue;
      }
      try {
        const raw = await this.opts.git.rawDiff(file);
        if (raw.trim()) parts.push(raw.trim());
      } catch {
        if (after !== null) parts.push(`--- ${file} (estratto, diff non disponibile)\n${truncateMiddle(after, 1500)}`);
      }
    }
    return parts.join('\n');
  }

  /**
   * Fresh-Eyes gate run before /goal accepts GOAL_COMPLETE: deterministic stub scan of the goal's change set + an
   * isolated read-only reviewer that sees ONLY the goal, the tracked checklist, files + symbol index + diff, real
   * build/test outcomes and stub hits, and must write a 1-to-1 requirement-coverage matrix.
   * - accept: no stubs and the reviewer found nothing blocking (or the reviewer itself failed: infrastructure errors
   *   never block the goal while no stubs are left).
   * - retry: CRITICO/ALTO issues, PARZIALE/MOCKUP/MANCANTE requirements or stubs → fix prompt for the coder.
   * - reject: still blocking at round AUDITOR_MAX_ROUNDS (no pointless extra fix round): the goal ends `blocked`, never
   *   a false `done`.
   */
  private async freshEyesGate(
    goalText: string,
    round: number,
    signal: AbortSignal,
    lastBlockingReason: string | null = null,
  ): Promise<{ outcome: 'accept' } | { outcome: 'retry'; prompt: string; reason: string } | { outcome: 'reject'; reason: string }> {
    const settings = this.opts.getSettings();
    const root = this.opts.getRoot() ?? '';
    const files = [...this.editBaseline.keys()];
    const stubHits: StubHit[] = scanForStubs(root, files, { baseline: this.editBaseline });
    if (round > AUDITOR_MAX_ROUNDS) {
      // Defensive: the runner never asks for more rounds (the last one rejects), but never accept open blockers here.
      if (stubHits.length === 0 && !lastBlockingReason) return { outcome: 'accept' };
      return this.rejectGoalCompletion([lastBlockingReason ?? '', stubHits.length ? `${stubHits.length} segnaposto/mockup nel codice:\n${formatStubHits(stubHits, 8)}` : ''].filter(Boolean).join('\n'));
    }
    const runReviewer = settings.goalFreshEyesAudit !== false;
    if (!runReviewer && stubHits.length === 0) return { outcome: 'accept' };

    const card: ToolMessage = {
      id: randomUUID(),
      kind: 'tool',
      ts: Date.now(),
      tool: 'fresh_eyes_audit',
      title: `Fresh-Eyes Audit · round ${round}/${AUDITOR_MAX_ROUNDS} · ${files.length} file`,
      args: { round, maxRounds: AUDITOR_MAX_ROUNDS, files: files.length },
      status: 'running',
      output: '',
      durationMs: null,
      mutating: false,
      filePath: null,
    };
    this.addUi(card);
    this.setPhase('tool');
    const started = Date.now();
    const progress: string[] = stubHits.length ? [`Scanner segnaposto: ${stubHits.length} trovati`] : ['Scanner segnaposto: nessuno'];
    let result: AuditorResult | null = null;
    if (runReviewer) {
      try {
        result = await runFreshEyesAudit({
          goal: goalText,
          round,
          maxRounds: AUDITOR_MAX_ROUNDS,
          files: files.map((file) => ({ file, ...(this.touched.get(file) ?? { added: 0, deleted: 0 }) })),
          diff: await this.buildAuditDiff(files),
          commands: this.recentCommands,
          stubHits,
          todos: this.state.todos.map((t) => ({ title: t.title, status: t.status })),
          symbolIndex: buildSymbolIndex(root, files),
          // A change set without the coverage matrix is not a trustworthy PASS (one reformat request, then blocking).
          requireCoverage: files.length > 0,
          baseUrl: this.opts.serverUrl(),
          model: this.opts.getModelAlias?.() ?? null,
          nCtx: this.opts.getNCtx(),
          root,
          settings,
          git: this.opts.git,
          think: this.state.think,
          signal,
          onProgress: (p) => {
            progress.push(`Revisore · passo ${p.step}/${p.maxSteps}${p.tool ? ` · ${p.tool}${p.detail ? ` ${p.detail}` : ''}` : ''}`);
            this.updateUi(card.id, { output: truncateMiddle(progress.join('\n'), TOOL_PREVIEW_CHARS) });
          },
        });
      } catch (err) {
        if (isAbort(err, signal)) {
          this.updateUi(card.id, { status: 'error', output: 'Audit interrotto dall’utente.', durationMs: Date.now() - started });
          return { outcome: 'accept' };
        }
        result = null;
        progress.push(`Errore del revisore: ${(err as Error).message}`);
      }
    }
    // An unreadable report (no verdict, no coverage, no issues) is a reviewer failure, not evidence about the code.
    const reviewerFailed = runReviewer && (!result || result.stopReason === 'error' || (result.verdict === 'UNKNOWN' && !result.blocking));
    const blockingIssues = result?.issues.filter((i) => i.severity === 'CRITICO' || i.severity === 'ALTO') ?? [];
    const uncovered = result?.coverage.filter((r) => r.status !== 'IMPLEMENTATO') ?? [];
    const blocked = stubHits.length > 0 || Boolean(result?.blocking);
    const report = [
      result ? formatAuditResult(result, round) : progress.join('\n'),
      stubHits.length ? `\nSegnaposto (scanner deterministico):\n${formatStubHits(stubHits)}` : '',
    ].join('');
    this.updateUi(card.id, { status: blocked ? 'error' : 'done', output: truncateMiddle(report, TOOL_PREVIEW_CHARS), durationMs: Date.now() - started });
    if (!blocked) {
      if (reviewerFailed) this.addSystem('warn', 'Fresh-Eyes Audit non concluso (errore o report illeggibile del revisore): completamento accettato sulla base dell’auto-audit.');
      else this.addSystem('info', `Fresh-Eyes Audit superato (round ${round}/${AUDITOR_MAX_ROUNDS}).`);
      return { outcome: 'accept' };
    }
    const reasons = [
      uncovered.length ? `${uncovered.length} requisiti ${[...new Set(uncovered.map((r) => r.status))].join('/')}` : '',
      blockingIssues.filter((i) => i.source !== 'coverage').length ? `${blockingIssues.filter((i) => i.source !== 'coverage').length} problemi CRITICO/ALTO` : '',
      result?.missingCoverageSection && result.blocking && !uncovered.length ? 'copertura dei requisiti non dimostrata' : '',
      stubHits.length ? `${stubHits.length} segnaposto` : '',
    ]
      .filter(Boolean)
      .join(' + ');
    const detail = [
      ...uncovered.slice(0, 10).map((r) => `- [${r.status}] ${r.requirement}${r.evidence ? ` · ${r.evidence}` : ''}`),
      ...blockingIssues.filter((i) => i.source !== 'coverage' || !uncovered.length).slice(0, 8).map((i) => `- ${i.severity} · ${i.text}`),
      ...(stubHits.length ? [formatStubHits(stubHits, 8)] : []),
    ].join('\n');
    const reason = `${reasons}${detail ? `\n${detail}` : ''}`;
    if (round >= AUDITOR_MAX_ROUNDS) return this.rejectGoalCompletion(reason);
    this.addSystem('warn', `Fresh-Eyes Audit (round ${round}/${AUDITOR_MAX_ROUNDS}): GOAL_COMPLETE rifiutato (${reasons}). Il coder corregge, ricompila e verifica.`);
    return {
      outcome: 'retry',
      reason,
      prompt: buildAuditFixPrompt({
        goal: GOAL_REF,
        round,
        maxRounds: AUDITOR_MAX_ROUNDS,
        issues: result?.issues ?? [],
        stubHits,
        goalCompleteMarker: GOAL_COMPLETE,
        coverage: result?.coverage,
      }),
    };
  }

  /** Final refusal of GOAL_COMPLETE once the Fresh-Eyes rounds are exhausted with real blockers still open. */
  private rejectGoalCompletion(reason: string): { outcome: 'reject'; reason: string } {
    this.addSystem(
      'error',
      `Fresh-Eyes Audit: round esauriti (${AUDITOR_MAX_ROUNDS}) con problemi ancora aperti — GOAL_COMPLETE rifiutato, il goal NON è completato (stato: blocked).\n${truncateMiddle(reason, 2400)}`,
    );
    return { outcome: 'reject', reason };
  }

  private waitApproval(id: string, signal: AbortSignal): Promise<ApprovalDecision> {
    return new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => {
        if (this.approvals.delete(id)) resolve('reject');
      };
      this.approvals.set(id, (decision) => {
        signal.removeEventListener('abort', onAbort);
        resolve(decision);
      });
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ------------------------------------------------------------ compaction
  /** The /goal currently driving the run (working|audit); null once it ended or when there is none. */
  private activeGoal(): GoalState | null {
    const g = this.state.goal;
    return g && (g.phase === 'working' || g.phase === 'audit') ? g : null;
  }

  /** Files edited after the last verification; null when some edited file has no recorded position (the order is unknown, never "no"). */
  private editsAfterVerification(edited: ReadonlyArray<{ file: string }>, v: { editSeq: number } | null): string[] | null {
    if (!v) return edited.map((f) => f.file);
    if (edited.some((f) => !this.fileEditSeq.has(f.file.replace(/\\/g, '/').trim()))) return null;
    return [...this.fileEditSeq].filter(([, seq]) => seq > v.editSeq).map(([f]) => f);
  }

  /**
   * A reopened chat has no live verification state: rebuilds it from the persisted tool cards (their order is the real order).
   * The last verifying run_command card becomes `lastVerification`; edits after that card count as after it.
   */
  private hydrateVerificationFromUi(): void {
    this.resetVerificationState();
    for (const m of this.ui) {
      if (m.kind !== 'tool') continue;
      if ((m.tool === 'edit_file' || m.tool === 'write_file') && m.status === 'done' && m.filePath) {
        this.fileEditSeq.set(m.filePath.replace(/\\/g, '/').trim(), ++this.editSeq);
      } else if (m.tool === 'run_command' && (m.status === 'done' || m.status === 'error')) {
        const cmd = (typeof m.args?.command === 'string' ? m.args.command : m.title.replace(/^run_command\s+/i, '')).replace(/\s+/g, ' ').trim().slice(0, 200);
        const output = m.output ?? '';
        // Same filter as the live run: a successful read-only probe is not a verification.
        if (!cmd || (m.status === 'done' && isReadOnlyCommand(cmd))) continue;
        this.lastVerification = {
          command: cmd,
          ok: m.status === 'done',
          timedOut: output.includes('[DIAGNOSI TIMEOUT'),
          tail: output.length > 900 ? output.slice(-900) : output,
          editSeq: this.editSeq,
        };
      }
    }
  }

  private resetVerificationState(): void {
    this.editSeq = 0;
    this.fileEditSeq.clear();
    this.lastVerification = null;
  }

  /** Tokens of the tool schemas sent with every request, estimated once per tool set. */
  private toolSchemaTokens(): number {
    const readOnly = modeMeta(this.state.mode).readOnly;
    const flags = { vault: this.vaultActive(), memory: Boolean(this.opts.memory) };
    const key = `${readOnly}|${flags.vault}|${flags.memory}`;
    if (this.toolTokens?.key !== key) {
      this.toolTokens = { key, tokens: Math.ceil(JSON.stringify(getToolSchemas(readOnly, flags)).length / CHARS_PER_TOKEN) };
    }
    return this.toolTokens.tokens;
  }

  /** Estimated tokens of the NEXT request: system prompt, history, the per-turn extras on the last user message and the tool schemas. */
  private usedTokens(): number {
    return Math.round((estimateTokens(this.composeRequest(false), 1) + this.toolSchemaTokens()) * this.calibration);
  }

  /** Everything in the next request except the history messages (system prompt, extras, tool schemas). */
  private overheadTokens(): number {
    return Math.max(0, this.usedTokens() - estimateTokens(this.messages, this.calibration));
  }

  /** Auto (threshold) or forced (/compact) compaction. Returns true if anything changed. */
  /** Effective auto-compaction threshold: the user setting, capped at GOAL_COMPACT_THRESHOLD_CAP during /goal. */
  private compactThreshold(): number {
    const base = this.opts.getSettings().compactThreshold;
    return this.state.mode === 'goal' ? Math.min(base, GOAL_COMPACT_THRESHOLD_CAP) : base;
  }

  private async compact(force: boolean, signal: AbortSignal, focus?: string): Promise<boolean> {
    const max = this.nCtx();
    const threshold = this.compactThreshold();
    if (!force && this.usedTokens() / max < threshold) return false;

    const notes: string[] = [];
    // Lossless mode archives complete messages: stage 1 (lossy trimming of old tool outputs) is skipped so the archive is integral.
    const lossless = this.opts.vault?.canArchive() ?? false;
    const stage1 = (): void => {
      const s1 = trimOldToolOutputs(this.messages);
      if (s1.changed > 0) {
        this.messages = s1.messages;
        notes.push(`output di ${s1.changed} tool ridotti`);
      }
    };
    if (!lossless) {
      stage1();
      // Hysteresis: stage 1 alone ends the compaction only if it freed real room. Trimming "just below the threshold"
      // re-triggered on almost every tool round, and each trim edits the middle of the history, so llama-server
      // re-processed ~20k prompt tokens per round (measured on Qwen4: ~25% of a /goal wall time).
      if (!force && this.usedTokens() / max < Math.max(COMPACT_LOW_WATER_MIN, threshold - COMPACT_HYSTERESIS)) {
        this.announceCompaction(`Contesto compattato (${notes.join(', ')}).`, 'info');
        return true;
      }
    }

    const carried = this.carriedModelSummary();
    const split = splitForSummary(this.messages, force && this.messages.length < TAIL_MESSAGES + 3 ? 2 : TAIL_MESSAGES);
    const nothingToSummarize = split.head.every(isStateMessage);
    if (nothingToSummarize) {
      if (lossless) stage1();
      this.dropIfOverflowing(max, notes);
      if (notes.length > 0) {
        this.applyCompaction(this.messages, carried, max, notes, 'drop');
        this.announceCompaction(`Contesto compattato (${notes.join(', ')}).`, 'info');
        return true;
      }
      if (force) this.notice('info', 'Cronologia già breve: niente da compattare.');
      return false;
    }

    this.setPhase('compacting');
    try {
      let archived = false;
      if (lossless && this.opts.vault) {
        try {
          const res = await this.opts.vault.archiveTurns(split.head, {
            project: this.projectName(),
            date: new Date(),
            compactionNo: this.state.context.compactions + 1,
            goal: this.activeGoal()?.text ?? null,
          });
          this.recordArchive(res.turns);
          notes.push(`${split.head.length} messaggi archiviati in ${res.path}`);
          archived = true;
        } catch {
          archived = false; // vault write failed: fall back to the LLM summary below
        }
      }
      // During an active /goal the state block is the whole summary: no LLM call (each one cost ~35 s on the single slot).
      let summary = carried;
      if (!archived && (focus || !this.activeGoal())) {
        summary = await this.summarize(this.summaryInput(split.head), signal, focus);
        if (!summary.trim()) throw new Error('riassunto vuoto');
      }
      if (!archived) notes.push(`${split.head.length} messaggi riassunti`);
      this.applyCompaction(split.tail, summary, max, notes, 'drop');
      this.announceCompaction(`Contesto compattato (${notes.join(', ')}).`, 'info');
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      const before = this.messages.length;
      this.applyCompaction(this.messages, carried, max, notes, 'fallback', Math.max(0.2, threshold - 0.1));
      this.announceCompaction(
        `Riassunto non riuscito (${(err as Error).message}): eliminati ${Math.max(0, before - this.messages.length)} messaggi più vecchi.`,
        'warn',
      );
    }
    return true;
  }

  /** The model-written summary of an earlier (LLM-path) compaction, carried verbatim and labelled unverified. */
  private carriedModelSummary(): string {
    const m = this.messages.find(isStateMessage);
    return m ? modelSummaryOf(m) : '';
  }

  /** Head messages as the summary request sees them: state blocks are dropped, only their model summary is kept. */
  private summaryInput(head: readonly ChatMessage[]): ChatMessage[] {
    return head.flatMap((m): ChatMessage[] => {
      if (!isStateMessage(m)) return [m];
      const prev = modelSummaryOf(m);
      return prev ? [{ role: 'user', content: `[RIEPILOGO PRECEDENTE, non verificato]\n${prev}` }] : [];
    });
  }

  private recordArchive(turns: ReadonlyArray<{ path: string; k: number; label: string }>): void {
    const at = Date.now();
    this.archiveRefs.push(...turns.map((t) => ({ path: t.path, turn: t.k, label: t.label, at })));
    if (this.archiveRefs.length > ARCHIVE_REFS_MAX) this.archiveRefs.splice(0, this.archiveRefs.length - ARCHIVE_REFS_MAX);
    this.chat.dirty = true;
    this.scheduleSave();
  }

  /** Latest real user request, verbatim (the UI log is never compacted). */
  private latestUserRequest(): string | null {
    for (let i = this.ui.length - 1; i >= 0; i--) {
      const m = this.ui[i];
      if (m.kind === 'user') return m.text;
    }
    return null;
  }

  private lastAssistantNote(): string {
    for (let i = this.ui.length - 1; i >= 0; i--) {
      const m = this.ui[i];
      if (m.kind === 'assistant' && m.text.trim()) return m.text;
    }
    return '';
  }

  private filesRead(): string[] {
    const seen: string[] = [];
    for (let i = this.ui.length - 1; i >= 0 && seen.length < 20; i--) {
      const m = this.ui[i];
      if (m.kind === 'tool' && m.tool === 'read_file' && m.status === 'done' && typeof m.args?.path === 'string' && !seen.includes(m.args.path)) seen.push(m.args.path);
    }
    return seen.reverse();
  }

  /** The `<stato_compito>` block, rendered from durable state only (checklist, edits, last real command, failures, archive, UI log). */
  private taskStateBlock(compactionNo = this.state.context.compactions + 1): string {
    const goal = this.activeGoal();
    const v = this.lastVerification;
    const edited = this.workingMemory.getEditedFiles();
    return buildTaskStateBlock({
      goal: goal ? { cycle: goal.cycle, ...(goal.maxCycles ? { maxCycles: goal.maxCycles } : {}), phase: goal.phase, text: goal.text } : null,
      userRequest: this.latestUserRequest(),
      instruction: this.turnInstruction || null,
      todos: this.state.todos,
      edited,
      verification: v ? { command: v.command, ok: v.ok, timedOut: v.timedOut, tail: v.tail } : null,
      editedAfterVerification: this.editsAfterVerification(edited, v),
      failed: this.workingMemory.getFailedAttempts(),
      filesRead: this.filesRead(),
      lastNote: this.lastAssistantNote(),
      archive: this.archiveRefs,
      compactions: compactionNo,
    });
  }

  /**
   * Every compaction path ends here: the context becomes [state block] + `rest`, with exactly one current state block
   * (a previous one, an old summary or a legacy goal pin is replaced). 'drop' trims `rest` only when the window is nearly
   * full; 'fallback' (summary failed) always drops the oldest groups down to `targetRatio` of the window.
   */
  private applyCompaction(rest: readonly ChatMessage[], modelSummary: string, max: number, notes: string[], mode: 'drop' | 'fallback', targetRatio = 0.7): void {
    const state = buildStateMessage(this.taskStateBlock(), modelSummary);
    const reserve = estimateTokens([state], this.calibration);
    this.messages = rest.filter((m) => !isStateMessage(m));
    if (mode === 'fallback') {
      this.messages = dropOldestUntil(this.messages, Math.max(256, targetRatio * max - this.overheadTokens() - reserve), this.calibration);
    } else {
      this.dropIfOverflowing(max, notes, reserve);
    }
    this.messages = [state, ...this.messages];
    // The system prompt carries the checklist and the goal: rebuild it once now (the compaction already invalidates the KV cache).
    this.baseSystemPrompt = null;
    this.turnWorkingMemoryText = this.workingMemory.renderPromptBlock();
    this.turnTodosText = null;
  }

  /**
   * Re-renders the state block in place (goal over: its "see the goal in the system prompt" line would be stale).
   * No block, no change: it never creates one.
   */
  private refreshStateBlock(): void {
    const i = this.messages.findIndex(isStateMessage);
    if (i < 0) return;
    this.messages = this.messages.map((m, k) => (k === i ? buildStateMessage(this.taskStateBlock(this.state.context.compactions), modelSummaryOf(m)) : m));
  }

  /** Last resort: when even the compacted history nearly fills the window, drop the oldest groups. */
  private dropIfOverflowing(max: number, notes: string[], reserve = 0): void {
    if ((this.usedTokens() + reserve) / max < 0.92) return;
    const before = this.messages.length;
    this.messages = dropOldestUntil(this.messages, Math.max(256, 0.7 * max - this.overheadTokens() - reserve), this.calibration);
    if (this.messages.length < before) notes.push(`eliminati ${before - this.messages.length} messaggi più vecchi`);
  }

  private async summarize(head: ChatMessage[], signal: AbortSignal, focus?: string): Promise<string> {
    const result = await streamChat({
      baseUrl: this.opts.serverUrl(),
      model: this.opts.getModelAlias?.() ?? null,
      messages: buildSummaryRequest(head, this.nCtx(), this.calibration, focus),
      thinking: false,
      nCtx: this.opts.getNCtx(),
      promptTokens: 0,
      maxTokens: 700,
      signal,
    });
    return splitThink(result.content).text;
  }

  private announceCompaction(text: string, level: SystemMessage['level']): void {
    this.state.context.compactions++;
    this.addSystem(level, text);
    this.refreshContext();
    this.emitState();
  }

  // ------------------------------------------------------------ events
  private snapshot(): AgentState {
    return {
      ...this.state,
      context: {
        ...this.state.context,
        ...(this.state.context.breakdown ? { breakdown: { ...this.state.context.breakdown } } : {}),
      },
      goal: this.state.goal ? { ...this.state.goal } : null,
      todos: this.state.todos.map((t) => ({ ...t })),
      queue: this.queue.map((q) => ({ ...q.item })),
    };
  }

  private emitState(): void {
    this.opts.emit({ type: 'state', state: this.snapshot() });
  }

  private setPhase(phase: AgentState['phase']): void {
    if (this.state.phase === phase) return;
    this.state.phase = phase;
    this.emitState();
  }

  private addUi(msg: UiMessage): void {
    if (!this.chat.projectRoot) this.chat.projectRoot = this.projectKey(); // pinned at the first message
    this.ui.push(msg);
    this.chat.dirty = true;
    if (msg.kind === 'user' || msg.kind === 'assistant' || msg.kind === 'tool') {
      this.chat.updatedAt = msg.ts || Date.now();
    }
    this.opts.emit({ type: 'message:add', message: { ...msg } as UiMessage });
    this.scheduleSave();
  }

  private updateUi(id: string, patch: Partial<AssistantMessage> | Partial<ToolMessage>): void {
    const target = this.ui.find((m) => m.id === id);
    if (!target) return;
    Object.assign(target, patch);
    this.chat.dirty = true;
    this.chat.updatedAt = Date.now();
    this.opts.emit({ type: 'message:update', id, patch: { ...patch } });
    this.scheduleSave();
  }

  private addSystem(level: SystemMessage['level'], text: string, notePath?: string): void {
    this.addUi({ id: randomUUID(), kind: 'system', ts: Date.now(), text, level, ...(notePath ? { notePath } : {}) });
  }

  private notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.opts.emit({ type: 'notice', level, text });
  }
}
