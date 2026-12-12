// Settings persistence + validation (no electron: the file path is injected).
import fs from 'node:fs';
import path from 'node:path';
import type { Settings } from '../../shared/types';
import { isLoopbackUrl } from '../agent/security';
import { DEFAULT_EMBED_MODEL, isEmbedModelFile } from '../vault/embed-profiles';
import { isVaultApproved, vaultApprovalKey } from '../vault/vault-paths';
import { normalizeProjectKey } from './chat-store';

/** Default global vault: only the CUCK_DEFAULT_VAULT env var, and only when it points to an existing folder. */
function defaultVaultPath(): string {
  const p = process.env.CUCK_DEFAULT_VAULT;
  if (!p) return '';
  try {
    return fs.statSync(p).isDirectory() ? p : '';
  } catch {
    return '';
  }
}

const MAX_APPROVED = 50;

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  qwenRoot: '',
  serverUrl: 'http://127.0.0.1:8080',
  startScript: 'start-server.ps1',
  recentWorkspaces: [],
  lastWorkspace: null,
  thinkDefault: 'on',
  goalMaxCycles: 0,
  goalUseWorktree: false,
  goalAutoApprove: true,
  autoGoal: true,
  goalFreshEyesAudit: true,
  goalAutoRecover: true,
  goalCheckpointCommits: true,
  goalWrapUpMinutes: 30,
  modelQuant: 'auto',
  serverCtxSize: 32768,
  reasoningEffort: 'high',
  compactThreshold: 0.72,
  commandTimeoutSec: 45,
  diffView: 'split',
  sidebarVisible: true,
  rightPanelWidth: 480,
  bottomDrawerOpen: false,
  bottomDrawerHeight: 240,
  vaultEnabled: true,
  vaultPath: defaultVaultPath(),
  vaultByProject: {},
  vaultAutoSaveLessons: true,
  vaultLosslessCompact: true,
  vaultUseContextScript: false,
  vaultContextScriptApproved: [],
  vaultBudgetTokens: 2400,
  vaultSemantic: false,
  vaultEmbedModel: DEFAULT_EMBED_MODEL,
  projects: [],
  collapsedProjects: [],
  lastChat: null,
};

/** startScript must be a bare *.ps1 file name: no separators, no "..", no drive/stream characters. */
export function isBareScriptName(name: string): boolean {
  return name.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._ -]*\.ps1$/i.test(name) && !name.includes('..');
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function num(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const c = clamp(n, min, max);
  return integer ? Math.round(c) : c;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Validates a patch strictly (throws Italian Errors for invalid input). */
export function validatePatch(patch: unknown, base: Settings = DEFAULT_SETTINGS): Partial<Settings> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Impostazioni non valide.');
  const p = patch as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(p)) {
    if (!(key in DEFAULT_SETTINGS)) throw new Error(`Impostazione sconosciuta: ${key}`);
    if (key === 'vaultContextScriptApproved') continue; // main-managed: never writable through a patch
    out[key] = value;
  }
  if ('serverUrl' in out) {
    if (typeof out.serverUrl !== 'string' || !isLoopbackUrl(out.serverUrl)) {
      throw new Error('serverUrl non valido: sono ammessi solo 127.0.0.1, localhost e [::1].');
    }
    out.serverUrl = (out.serverUrl as string).replace(/\/+$/, '');
  }
  for (const k of ['qwenRoot', 'startScript', 'vaultPath'] as const) {
    if (k in out && (typeof out[k] !== 'string' || (out[k] as string).length > 1024 || (out[k] as string).includes('\0'))) {
      throw new Error(`${k} non valido.`);
    }
  }
  if ('startScript' in out && !isBareScriptName(out.startScript as string)) {
    throw new Error('startScript deve essere il nome di un file .ps1 (senza percorso e senza "..").');
  }
  if ('vaultEmbedModel' in out && !isEmbedModelFile(out.vaultEmbedModel)) {
    throw new Error('vaultEmbedModel deve essere il nome di un file .gguf (senza percorso e senza "..").');
  }
  if ('qwenRoot' in out && out.qwenRoot !== '') {
    const root = out.qwenRoot as string;
    const script = typeof out.startScript === 'string' ? out.startScript : base.startScript;
    if (!path.isAbsolute(root)) throw new Error('qwenRoot deve essere un percorso assoluto.');
    let isDir = false;
    try {
      isDir = fs.statSync(root).isDirectory();
    } catch {
      /* missing */
    }
    if (!isDir) throw new Error('qwenRoot deve essere una cartella esistente.');
    if (!fs.existsSync(path.join(root, script))) throw new Error(`qwenRoot non contiene ${script}.`);
  }
  if ('vaultPath' in out && out.vaultPath !== '' && !path.isAbsolute(out.vaultPath as string)) {
    throw new Error('vaultPath deve essere un percorso assoluto (o vuoto).');
  }
  if ('vaultByProject' in out) {
    const v = out.vaultByProject;
    if (!isStringRecord(v) || Object.keys(v).length > 200 || Object.entries(v).some(([k, x]) => k.length > 1024 || x.length > 1024 || x.includes('\0'))) {
      throw new Error('vaultByProject non valido.');
    }
  }
  for (const k of ['projects', 'collapsedProjects'] as const) {
    if (k in out && !isPathList(out[k])) throw new Error(`${k} non valido.`);
  }
  if ('lastChat' in out && out.lastChat !== null && !isLastChat(out.lastChat)) throw new Error('lastChat non valido.');
  return out as Partial<Settings>;
}

const MAX_PROJECTS = 200;

/** Approved-vault list: strings only (non-empty, bounded, no NUL), de-duplicated, at most MAX_APPROVED entries. */
function approvedList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || x === '' || x.length > 1024 || x.includes('\0')) continue;
    if (!out.includes(x)) out.push(x);
    if (out.length >= MAX_APPROVED) break;
  }
  return out;
}

function isPathList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= MAX_PROJECTS && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 1024 && !x.includes('\0'));
}

function isLastChat(v: unknown): v is NonNullable<Settings['lastChat']> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.projectRoot === 'string' &&
    o.projectRoot.length > 0 &&
    o.projectRoot.length <= 1024 &&
    !o.projectRoot.includes('\0') &&
    typeof o.chatId === 'string' &&
    o.chatId.length > 0 &&
    o.chatId.length <= 100
  );
}

function pathList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || x === '' || x.length > 1024 || x.includes('\0')) continue;
    const key = normalizeProjectKey(x);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
    if (out.length >= MAX_PROJECTS) break;
  }
  return out;
}

/** Merges a validated patch into `base`, clamping numeric values and enums. */
export function mergeSettings(base: Settings, patch: Partial<Settings>): Settings {
  const m: Settings = { ...base, ...patch };
  return {
    theme: oneOf(m.theme, ['system', 'light', 'dark'] as const, base.theme),
    qwenRoot: typeof m.qwenRoot === 'string' ? m.qwenRoot : base.qwenRoot,
    serverUrl: typeof m.serverUrl === 'string' && isLoopbackUrl(m.serverUrl) ? m.serverUrl : DEFAULT_SETTINGS.serverUrl,
    startScript: typeof m.startScript === 'string' && isBareScriptName(m.startScript) ? m.startScript : DEFAULT_SETTINGS.startScript,
    recentWorkspaces: Array.isArray(m.recentWorkspaces)
      ? m.recentWorkspaces.filter((x): x is string => typeof x === 'string').slice(0, 8)
      : [],
    lastWorkspace: typeof m.lastWorkspace === 'string' ? m.lastWorkspace : null,
    thinkDefault: oneOf(m.thinkDefault, ['auto', 'on', 'off'] as const, base.thinkDefault),
    goalMaxCycles: num(m.goalMaxCycles, DEFAULT_SETTINGS.goalMaxCycles, 0, Number.MAX_SAFE_INTEGER, true),
    goalUseWorktree: m.goalUseWorktree === true,
    goalAutoApprove: m.goalAutoApprove !== false,
    autoGoal: m.autoGoal !== false,
    goalFreshEyesAudit: m.goalFreshEyesAudit !== false,
    goalAutoRecover: m.goalAutoRecover !== false,
    goalCheckpointCommits: m.goalCheckpointCommits !== false,
    goalWrapUpMinutes: num(m.goalWrapUpMinutes, DEFAULT_SETTINGS.goalWrapUpMinutes, 10, 120, true),
    modelQuant: oneOf(m.modelQuant, ['auto', 'IQ2_S', 'IQ3_XXS'] as const, base.modelQuant),
    serverCtxSize: num(m.serverCtxSize, DEFAULT_SETTINGS.serverCtxSize, 8192, 262144, true),
    reasoningEffort: oneOf(m.reasoningEffort, ['high', 'xhigh'] as const, base.reasoningEffort),
    compactThreshold: num(m.compactThreshold, DEFAULT_SETTINGS.compactThreshold, 0.5, 0.9),
    commandTimeoutSec: num(m.commandTimeoutSec, DEFAULT_SETTINGS.commandTimeoutSec, 5, 300, true),
    diffView: oneOf(m.diffView, ['inline', 'split'] as const, base.diffView),
    sidebarVisible: m.sidebarVisible !== false,
    rightPanelWidth: num(m.rightPanelWidth, DEFAULT_SETTINGS.rightPanelWidth, 360, 760, true),
    bottomDrawerOpen: m.bottomDrawerOpen === true,
    bottomDrawerHeight: num(m.bottomDrawerHeight, DEFAULT_SETTINGS.bottomDrawerHeight, 140, 900, true),
    vaultEnabled: m.vaultEnabled !== false,
    vaultPath: typeof m.vaultPath === 'string' ? m.vaultPath : base.vaultPath,
    vaultByProject: isStringRecord(m.vaultByProject) ? { ...m.vaultByProject } : {},
    vaultAutoSaveLessons: m.vaultAutoSaveLessons === true,
    vaultLosslessCompact: m.vaultLosslessCompact !== false,
    vaultUseContextScript: m.vaultUseContextScript === true,
    vaultContextScriptApproved: approvedList(m.vaultContextScriptApproved),
    vaultBudgetTokens: num(m.vaultBudgetTokens, DEFAULT_SETTINGS.vaultBudgetTokens, 1800, 2400, true),
    vaultSemantic: m.vaultSemantic === true,
    vaultEmbedModel: isEmbedModelFile(m.vaultEmbedModel) ? m.vaultEmbedModel : DEFAULT_EMBED_MODEL,
    projects: pathList(m.projects),
    collapsedProjects: pathList(m.collapsedProjects),
    lastChat: isLastChat(m.lastChat) ? { projectRoot: m.lastChat.projectRoot, chatId: m.lastChat.chatId } : null,
  };
}

export type SettingsListener = (settings: Settings, prev: Settings) => void;

export class SettingsStore {
  private current: Settings;
  private listeners = new Set<SettingsListener>();

  constructor(private readonly file: string) {
    this.current = this.load();
  }

  private load(): Settings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Settings> & { settingsVersion?: number };
      const safe: Partial<Settings> = {};
      for (const [k, v] of Object.entries(raw)) if (k in DEFAULT_SETTINGS) (safe as Record<string, unknown>)[k] = v;
      // Older versions persisted the implicit 30-cycle cap with every settings update.
      if (!raw.settingsVersion && raw.goalMaxCycles === 30) safe.goalMaxCycles = 0;
      // Migration (v2): lower legacy untouched default commandTimeoutSec (120s -> 45s) to prevent interactive hangs.
      if ((!raw.settingsVersion || raw.settingsVersion < 2) && raw.commandTimeoutSec === 120) {
        safe.commandTimeoutSec = DEFAULT_SETTINGS.commandTimeoutSec;
      }
      // Migration (UX v3): settings written before the sidebar rewrite have no `projects` key -> seed it from existing recents.
      if (!('projects' in raw) && Array.isArray(raw.recentWorkspaces)) {
        safe.projects = raw.recentWorkspaces.filter((p) => {
          if (typeof p !== 'string' || !p) return false;
          try {
            return fs.statSync(p).isDirectory();
          } catch {
            return false;
          }
        });
      }
      return mergeSettings(DEFAULT_SETTINGS, safe);
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  get(): Settings {
    return {
      ...this.current,
      recentWorkspaces: [...this.current.recentWorkspaces],
      vaultByProject: { ...this.current.vaultByProject },
      projects: [...this.current.projects],
      collapsedProjects: [...this.current.collapsedProjects],
      vaultContextScriptApproved: [...this.current.vaultContextScriptApproved],
      lastChat: this.current.lastChat ? { ...this.current.lastChat } : null,
    };
  }

  update(patch: unknown): Settings {
    const prev = this.current;
    const valid = validatePatch(patch, prev);
    const next = mergeSettings(prev, valid);
    // Enabling the script through a settings save approves the vault in use right now (and only that one).
    if (valid.vaultUseContextScript === true && next.vaultPath) {
      const key = vaultApprovalKey(next.vaultPath);
      if (key && !isVaultApproved(next.vaultPath, next.vaultContextScriptApproved)) {
        next.vaultContextScriptApproved = [...next.vaultContextScriptApproved, key].slice(-MAX_APPROVED);
      }
    }
    this.current = next;
    this.persist();
    for (const l of this.listeners) l(this.get(), prev);
    return this.get();
  }

  onChange(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...this.current, settingsVersion: 2 }, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* settings are best-effort; the in-memory value stays authoritative */
    }
  }
}

// ---------------------------------------------------------------- qwenRoot detection
export interface QwenRootInputs {
  settingsRoot: string;
  portableDir?: string | null;
  appPath?: string | null;
  home?: string | null;
  startScript?: string;
  exists?: (p: string) => boolean;
}

/** First folder containing start-server.ps1: settings -> PORTABLE_EXECUTABLE_DIR -> app path ancestors -> ~/Documents/QWEN4. */
export function detectQwenRoot(inp: QwenRootInputs): string | null {
  const script = inp.startScript || 'start-server.ps1';
  const exists = inp.exists ?? ((p: string) => fs.existsSync(p));
  const candidates: string[] = [];
  if (inp.settingsRoot) candidates.push(inp.settingsRoot);
  if (inp.portableDir) candidates.push(inp.portableDir);
  if (inp.appPath) {
    let dir = path.resolve(inp.appPath);
    for (let i = 0; i <= 4; i++) {
      candidates.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  if (inp.home) candidates.push(path.join(inp.home, 'Documents', 'QWEN4'));
  for (const c of candidates) {
    if (exists(path.join(c, script))) return c;
  }
  return null;
}
