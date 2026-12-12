// VaultService: orchestrates the Vault Brain (selection precedence, index + watcher, turn injection, tools,
// lesson drafts, lossless archive, goal-from-note). Electron-free: settings/workspace/emit are injected.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  DroppedNoteInfo,
  LessonCategory,
  LessonDraft,
  Settings,
  VaultArea,
  VaultEvent,
  VaultInfo,
  VaultNoteContent,
  VaultNoteSuggestion,
  VaultSearchHit,
  VaultSemanticStatus,
  VaultTurnContext,
} from '../../shared/types';
import type { ChatMessage } from '../agent/chat-types';
import { isInside, realpathDeepest } from '../agent/security';
import { areaOfPath, BRIEF_AREAS, detectStackTerms, detectTurnAreas, isVaultArea, stackFromFiles } from './areas';
import { extractChecklistItems, readNoteContent, tickInFile, MAX_NOTE_FILE_BYTES, type ChecklistItem, type NoteTodo } from './checklists';
import { ContextScript, findContextScript, type ContextBrief, type ScriptRunner } from './context-script';
import { errorSignature, formatErrorMatch, lookupError, type ErrorMatch, type ErrorSignature } from './error-memory';
import { buildInjection, clampBudget, WEB_FALLBACK_RULES } from './injector';
import { SKIP_DIRS, VaultIndex } from './indexer';
import { repairLessonLinks } from './link-repair';
import { archiveCompaction, type ArchiveMeta, type ArchiveResult } from './lossless';
import { extractWikilinks, isModelProposal, parseFrontmatter } from './markdown';
import { rankSections } from './ranker';
import { SemanticIndex, type SemanticHit, type SemanticIndexOptions } from './semantic-index';
import { isInWriteDir, isManagedNotePath, isVaultApproved, resolveInVault, vaultRelative, writeManagedNote, writeNewNote } from './vault-paths';
import { buildProposalDraft, linkNotesFromTurn, saveLessonDraft, type LinkNote } from './writeback';

const DECLARATION_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] as const;
const DECLARATION_RE =
  /(?:vault\s+dedicato|dedicated\s+vault)\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(?:`([^`\n]+)`|"([^"\n]+)"|'([^'\n]+)'|([^\n]+))/gi;
const TOOL_READ_MAX_LINES = 120;
const TOOL_READ_MAX_CHARS = 9000;
const PREVIEW_MAX_CHARS = 120_000;

export interface VaultServiceOptions {
  getSettings(): Settings;
  getWorkspace(): { root: string | null; mainWorktree: string | null };
  updateSettings(patch: Partial<Settings>): void;
  emit(e: VaultEvent): void;
  scriptRunner?: ScriptRunner;
  /** fs.watch debounce (default 300 ms). */
  debounceMs?: number;
  /** false disables fs.watch (tests). */
  watch?: boolean;
  /** Vault notes (never `_cuckCoDe/`) injected in a turn or opened with vault_read: feeds the per-project usage counts. */
  onNotesUsed?: (paths: string[]) => void;
  /** A note under `_cuckCoDe/` changed on disk (watcher, or saved by the app): the memory notes may need a read-back / rewrite. */
  onWriteDirChanged?: (rel: string) => void;
  /** Semantic (embedding) search host; without it the vault is BM25-only whatever the settings say. */
  semantic?: Omit<SemanticIndexOptions, 'getSettings' | 'onStatus'>;
}

/** First line of vault_read for a note proposed by the model (type: proposal / fonte: modello). */
export const UNVERIFIED_NOTE_WARNING = '⚠ Nota proposta dal modello, NON verificata: controlla nel codice prima di basarti su di essa.';

interface Choice {
  path: string | null;
  source: VaultInfo['source'];
  dedicatedFrom: string | null;
  error: string | null;
}

export interface TurnRequest {
  prompt: string;
  rankText?: string;
  files?: readonly string[];
  modifyingCode: boolean;
  specNotes?: readonly string[];
  /** Signatures of commands still failing (error channel). */
  pendingErrors?: readonly ErrorSignature[];
}

export interface GoalNoteSpec {
  goalText: string;
  todos: string[];
  /** Vault-relative paths of the notes linked (1 hop) from the dropped note. */
  specNotes: string[];
  tick: { filePath: string; kind: 'md' | 'canvas'; items: Array<Pick<NoteTodo, 'line' | 'raw'> & { title: string }> } | null;
}

const samePathLoose = (a: string, b: string) => path.relative(path.resolve(a), path.resolve(b)) === '';

async function isDir(p: string): Promise<boolean> {
  return fsp.stat(p).then((s) => s.isDirectory(), () => false);
}

function emptyInfo(): VaultInfo {
  return {
    path: null,
    source: 'none',
    dedicatedFrom: null,
    noteCount: 0,
    sectionCount: 0,
    linkCount: 0,
    indexedAt: null,
    indexMs: null,
    watching: false,
    writable: false,
    hasContextScript: false,
    error: null,
    semantic: { state: 'off' },
  };
}

export class VaultService {
  private index: VaultIndex | null = null;
  private info: VaultInfo = emptyInfo();
  private scriptPath: string | null = null;
  private readonly script: ContextScript;
  private selectionKey = '';
  private chain: Promise<unknown> = Promise.resolve();
  private watcher: fs.FSWatcher | null = null;
  private pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pinned = new Set<string>();
  private excluded = new Set<string>();
  private lessons = new Map<string, LessonDraft>();
  /** Vault paths of every lesson saved in this process, in order (the runner links the ones saved while a goal ran). */
  private savedLessonLog: string[] = [];
  private pendingSaves = new Set<Promise<unknown>>();
  /** Notes opened with vault_read since the last `resetReadLog` (the plan note lists the ones used while planning). */
  private readLog = new Set<string>();
  private lastTurn: VaultTurnContext | null = null;
  private stackCache = new Map<string, string[]>();
  private turnSeq = 0;
  private readonly semantic: SemanticIndex | null;

  constructor(private readonly o: VaultServiceOptions) {
    this.script = new ContextScript(o.scriptRunner);
    this.semantic = o.semantic
      ? new SemanticIndex({
          ...o.semantic,
          getSettings: () => this.o.getSettings(),
          onStatus: (status) => this.emit({ type: 'semantic', status }),
        })
      : null;
  }

  // ------------------------------------------------------------ state
  getInfo(): VaultInfo {
    return { ...this.info, semantic: this.semanticStatus() };
  }

  private semanticStatus(): VaultSemanticStatus {
    return this.semantic?.getStatus() ?? { state: 'off' };
  }

  /** vaultSemantic / vaultEmbedModel changed: start or stop the embedding server and index. */
  onSettingsChanged(): void {
    void this.semantic?.onSettingsChanged().catch(() => undefined);
  }

  /** Semantic startup and queued syncs finished (tests). */
  async semanticSettled(): Promise<void> {
    await this.semantic?.settled();
  }

  isActive(): boolean {
    return this.index !== null;
  }

  isWritable(): boolean {
    return this.index !== null && this.info.writable;
  }

  /** Lossless compaction is possible: vault active + writable + setting on. */
  canArchive(): boolean {
    return this.isWritable() && this.o.getSettings().vaultLosslessCompact;
  }

  getRoot(): string | null {
    return this.info.path;
  }

  getIndex(): VaultIndex | null {
    return this.index;
  }

  getTurnContext(): VaultTurnContext | null {
    return this.lastTurn;
  }

  /** New conversation: pins/exclusions and the last turn context are per session. */
  resetSession(): void {
    this.pinned.clear();
    this.excluded.clear();
    this.lastTurn = null;
  }

  private emit(e: VaultEvent): void {
    try {
      this.o.emit(e);
    } catch {
      /* a failing listener must never break the agent */
    }
  }

  private notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.emit({ type: 'notice', level, text });
  }

  /**
   * Execution gate for vault-context.cjs (opt-in, closes RCE from untrusted repos): the setting must be on, the vault in use must be
   * the user's own global vault (never a project-declared / per-project one) and its realpath must be in the approved list.
   */
  private contextScriptAllowed(): boolean {
    const s = this.o.getSettings();
    const root = this.info.path;
    if (s.vaultUseContextScript !== true || !this.scriptPath || !root || this.info.source !== 'global' || !s.vaultPath) return false;
    return isVaultApproved(s.vaultPath, s.vaultContextScriptApproved) && isVaultApproved(root, s.vaultContextScriptApproved);
  }

  // ------------------------------------------------------------ selection (§6.2)
  /** Re-evaluates which vault applies (dedicated > global > none) and re-indexes only when it changed. */
  select(force = false): Promise<VaultInfo> {
    const run = this.chain.then(() => this.doSelect(force));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async declaredVault(dir: string): Promise<{ path: string; file: string } | null> {
    for (const file of DECLARATION_FILES) {
      let text: string;
      try {
        const abs = path.join(dir, file);
        const st = await fsp.stat(abs);
        if (!st.isFile() || st.size > 400_000) continue;
        text = await fsp.readFile(abs, 'utf8');
      } catch {
        continue;
      }
      for (const m of text.matchAll(DECLARATION_RE)) {
        const raw = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim().replace(/[\s*_]+$/g, '');
        if (!raw || raw.includes('\0') || raw.length > 1024) continue;
        const abs = path.resolve(dir, raw);
        if (await isDir(abs)) return { path: abs, file };
      }
    }
    return null;
  }

  private async choose(): Promise<Choice> {
    const s = this.o.getSettings();
    const none: Choice = { path: null, source: 'none', dedicatedFrom: null, error: null };
    if (!s.vaultEnabled) return none;
    const ws = this.o.getWorkspace();
    const main = ws.mainWorktree ?? ws.root;
    let error: string | null = null;

    if (main) {
      const key = Object.keys(s.vaultByProject ?? {}).find((k) => samePathLoose(k, main));
      const manual = key ? s.vaultByProject[key] : '';
      if (manual) {
        if (await isDir(manual)) return { path: path.resolve(manual), source: 'dedicated', dedicatedFrom: 'impostazioni', error: null };
        error = `Vault dedicato non trovato: ${manual}`;
      }
    }
    for (const dir of [ws.root, ws.mainWorktree]) {
      if (!dir) continue;
      const declared = await this.declaredVault(dir);
      if (declared) return { path: declared.path, source: 'dedicated', dedicatedFrom: declared.file, error: null };
    }
    if (s.vaultPath) {
      if (await isDir(s.vaultPath)) return { path: path.resolve(s.vaultPath), source: 'global', dedicatedFrom: null, error };
      error = error ?? `Vault non trovato: ${s.vaultPath}`;
    }
    return { ...none, error };
  }

  private async doSelect(force: boolean): Promise<VaultInfo> {
    const choice = await this.choose();
    const key = `${choice.path ?? ''}|${choice.source}|${choice.dedicatedFrom ?? ''}`;
    if (!force && key === this.selectionKey && (choice.path === null || this.index)) {
      if (this.info.error !== choice.error) {
        this.info = { ...this.info, error: choice.error };
        this.emit({ type: 'info', info: this.getInfo() });
      }
      return this.getInfo();
    }
    this.selectionKey = key;
    this.closeWatcher();
    this.script.clear();
    if (choice.path === null) {
      this.index = null;
      this.scriptPath = null;
      this.info = { ...emptyInfo(), error: choice.error };
      void this.semantic?.attach(null).catch(() => undefined);
      this.emit({ type: 'info', info: this.getInfo() });
      return this.getInfo();
    }
    const t0 = Date.now();
    try {
      const index = await VaultIndex.build(choice.path);
      this.index = index;
      this.scriptPath = findContextScript(choice.path);
      const writable = await fsp.access(choice.path, fs.constants.W_OK).then(() => true, () => false);
      this.info = {
        path: choice.path,
        source: choice.source,
        dedicatedFrom: choice.dedicatedFrom,
        ...index.stats,
        indexedAt: Date.now(),
        indexMs: Date.now() - t0,
        watching: false,
        writable,
        hasContextScript: this.scriptPath !== null,
        error: choice.error,
        semantic: { state: 'off' },
      };
      this.startWatcher(choice.path);
      // lesson notes written by older versions may hold [[links]] to notes that do not exist: fixed once, best effort
      if (writable) void repairLessonLinks(choice.path, index).catch(() => undefined);
    } catch (err) {
      this.index = null;
      this.scriptPath = null;
      this.info = { ...emptyInfo(), path: choice.path, source: choice.source, dedicatedFrom: choice.dedicatedFrom, error: `Indicizzazione non riuscita: ${(err as Error).message}` };
    }
    void this.semantic?.attach(this.index).catch(() => undefined);
    this.emit({ type: 'info', info: this.getInfo() });
    return this.getInfo();
  }

  reindex(): Promise<VaultInfo> {
    return this.select(true);
  }

  async link(dir: string, scope: 'global' | 'project'): Promise<VaultInfo> {
    const abs = path.resolve(dir);
    if (!(await isDir(abs))) throw new Error(`La cartella del vault non esiste: ${abs}`);
    if (scope === 'global') {
      this.o.updateSettings({ vaultPath: abs });
    } else {
      const ws = this.o.getWorkspace();
      const main = ws.mainWorktree ?? ws.root;
      if (!main) throw new Error('Nessun workspace aperto: impossibile collegare un vault al progetto.');
      const current = this.o.getSettings().vaultByProject ?? {};
      const key = Object.keys(current).find((k) => samePathLoose(k, main)) ?? main;
      this.o.updateSettings({ vaultByProject: { ...current, [key]: abs } });
    }
    return this.select(true);
  }

  async unlinkProject(): Promise<VaultInfo> {
    const ws = this.o.getWorkspace();
    const main = ws.mainWorktree ?? ws.root;
    if (main) {
      const current = { ...(this.o.getSettings().vaultByProject ?? {}) };
      for (const k of Object.keys(current)) if (samePathLoose(k, main)) delete current[k];
      this.o.updateSettings({ vaultByProject: current });
    }
    return this.select(true);
  }

  // ------------------------------------------------------------ watcher
  private startWatcher(root: string): void {
    if (this.o.watch === false) return;
    try {
      this.watcher = fs.watch(root, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const rel = String(filename).replace(/\\/g, '/');
        if (!/\.(md|canvas)$/i.test(rel) || rel.split('/').some((s) => SKIP_DIRS.has(s))) return;
        this.pending.add(rel);
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.flushPending(), this.o.debounceMs ?? 300);
      });
      this.watcher.on('error', () => this.closeWatcher());
      this.info = { ...this.info, watching: true };
    } catch {
      this.watcher = null;
    }
  }

  private closeWatcher(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    try {
      this.watcher?.close();
    } catch {
      /* already closed */
    }
    this.watcher = null;
    this.info = { ...this.info, watching: false };
  }

  /** Applies pending file changes to the index (incremental). Exposed for tests. */
  async flushPending(): Promise<void> {
    const index = this.index;
    if (!index) return;
    const files = [...this.pending];
    this.pending.clear();
    for (const rel of files) await index.updateFile(rel).catch(() => false);
    for (const rel of files) if (isInWriteDir(rel)) this.notifyWriteDir(rel);
    if (files.length > 0 && this.index === index) {
      if (files.some((f) => !isInWriteDir(f))) this.semantic?.noteChanged();
      this.info = { ...this.info, ...index.stats, indexedAt: Date.now() };
      this.emit({ type: 'info', info: this.getInfo() });
    }
  }

  private notifyWriteDir(rel: string): void {
    try {
      this.o.onWriteDirChanged?.(rel);
    } catch {
      /* a failing listener must never break the vault */
    }
  }

  dispose(): void {
    this.closeWatcher();
    void this.semantic?.dispose().catch(() => undefined);
  }

  // ------------------------------------------------------------ read API (UI + tools)
  search(query: string, area?: VaultArea, limit = 12, semantic?: readonly SemanticHit[]): VaultSearchHit[] {
    const index = this.index;
    if (!index || typeof query !== 'string' || !query.trim()) return [];
    const stack = this.stackCache.get(this.o.getWorkspace().root ?? '') ?? [];
    const ranked = rankSections(index, {
      query,
      areas: area ? [area] : [],
      stack,
      excluded: this.excluded,
      onlyArea: area,
      limit: limit * 2,
      semantic,
    });
    const hits: VaultSearchHit[] = [];
    for (const r of ranked) {
      hits.push({
        path: r.note.path,
        title: r.note.title,
        heading: r.section.heading,
        snippet: r.section.text.replace(/\s+/g, ' ').trim().slice(0, 300),
        score: Math.round(r.score * 100) / 100,
        area: r.note.area,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** Semantic hits for a query: [] when the feature is off, not ready or too slow (never throws, never waits past its timeout). */
  private async semanticFor(query: string): Promise<SemanticHit[]> {
    if (!this.semantic || !query.trim()) return [];
    return this.semantic.semanticHits(query).catch(() => []);
  }

  /** `search` with the semantic candidates fused in when the semantic index is ready. */
  async searchHybrid(query: string, area?: VaultArea, limit = 12): Promise<VaultSearchHit[]> {
    if (!this.index || typeof query !== 'string' || !query.trim()) return [];
    return this.search(query, area, limit, await this.semanticFor(query));
  }

  suggest(prefix: string): VaultNoteSuggestion[] {
    const index = this.index;
    if (!index || typeof prefix !== 'string') return [];
    const q = prefix.trim().toLowerCase();
    const scored: Array<{ s: number; n: { title: string; path: string; area: VaultArea } }> = [];
    for (const n of index.notes.values()) {
      if (n.path.startsWith('_cuckCoDe/Sessions/') || this.excluded.has(n.path)) continue;
      const names = [n.title, path.posix.basename(n.path).replace(/\.(md|canvas)$/i, ''), ...n.aliases].map((x) => x.toLowerCase());
      let best = 0;
      if (!q) best = n.isMoc ? 1 : 0;
      for (const name of names) {
        if (!q) break;
        if (name === q) best = Math.max(best, 100);
        else if (name.startsWith(q)) best = Math.max(best, 80);
        else if (name.split(/[^a-z0-9àèéìòù]+/).some((w) => w.startsWith(q))) best = Math.max(best, 60);
        else if (name.includes(q)) best = Math.max(best, 40);
        else {
          let i = 0;
          for (const c of name) if (c === q[i]) i++;
          if (i === q.length && q.length >= 2) best = Math.max(best, 20);
        }
      }
      if (best > 0) scored.push({ s: best - n.title.length / 1000, n: { title: n.title, path: n.path, area: n.area } });
    }
    return scored.sort((a, b) => b.s - a.s).slice(0, 8).map((x) => x.n);
  }

  /** Reads a vault note (read-only, .md/.canvas only). `heading` narrows to one section. */
  async readNote(rel: string, heading?: string): Promise<VaultNoteContent> {
    const { abs, relPath } = this.resolveNote(rel);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st?.isFile()) throw new Error(`Nota non trovata nel vault: ${rel}`);
    if (st.size > MAX_NOTE_FILE_BYTES * 2) throw new Error('Nota troppo grande per l’anteprima.');
    const raw = await fsp.readFile(abs, 'utf8');
    const note = this.index?.notes.get(relPath);
    let content = raw;
    let title = note?.title ?? path.posix.basename(relPath).replace(/\.(md|canvas)$/i, '');
    if (heading) {
      const sec = this.index?.findSection(relPath, heading);
      if (!sec) throw new Error(`Sezione "${heading}" non trovata in ${relPath}.`);
      content = sec.text;
      title = `${title} — ${sec.heading ?? ''}`.trim();
    }
    const truncated = content.length > PREVIEW_MAX_CHARS;
    const unverified = isModelProposal(note?.frontmatter ?? parseFrontmatter(raw).data);
    return { path: relPath, title, content: truncated ? content.slice(0, PREVIEW_MAX_CHARS) : content, truncated, ...(unverified ? { unverified: true } : {}) };
  }

  private resolveNote(rel: string): { abs: string; relPath: string } {
    const root = this.info.path;
    if (!this.index || !root) throw new Error('Vault Brain non attivo.');
    if (typeof rel !== 'string' || rel.trim() === '') throw new Error('Percorso nota mancante.');
    const input = path.isAbsolute(rel) ? (vaultRelative(root, rel) ?? '') : rel.replace(/\\/g, '/');
    const abs = resolveInVault(root, input || rel);
    const relPath = vaultRelative(root, abs);
    if (!relPath || !/\.(md|canvas)$/i.test(relPath)) throw new Error('Si possono leggere solo note .md / .canvas del vault.');
    return { abs, relPath };
  }

  /** Output of the vault_read tool: <= 120 lines / 9000 chars with a continuation hint. */
  async toolRead(rel: string, heading?: string, startLine?: number): Promise<string> {
    const note = await this.readNote(rel, heading || undefined);
    const lines = note.content.split(/\r?\n/);
    const start = Math.min(Math.max(1, Math.trunc(startLine ?? 1) || 1), Math.max(1, lines.length));
    const out: string[] = [];
    let chars = 0;
    let last = start - 1;
    for (let i = start; i <= lines.length && out.length < TOOL_READ_MAX_LINES; i++) {
      const l = lines[i - 1];
      if (chars + l.length > TOOL_READ_MAX_CHARS && out.length > 0) break;
      out.push(l.length > TOOL_READ_MAX_CHARS ? `${l.slice(0, TOOL_READ_MAX_CHARS)}…` : l);
      chars += l.length + 1;
      last = i;
    }
    const more = last < lines.length ? `\n[… continua: usa start_line=${last + 1} (righe ${last + 1}-${lines.length})]` : '';
    this.noteUsed([note.path]);
    this.readLog.add(note.path);
    const warning = note.unverified ? `${UNVERIFIED_NOTE_WARNING}\n` : '';
    return `${warning}Nota: ${note.path}${heading ? `#${heading}` : ''} (righe ${start}-${last} di ${lines.length})\n${out.join('\n')}${more}`;
  }

  resetReadLog(): void {
    this.readLog.clear();
  }

  /** Vault paths opened with vault_read since `resetReadLog`, with their titles. */
  readLogNotes(): Array<{ path: string; title: string }> {
    return [...this.readLog].map((p) => ({ path: p, title: this.index?.notes.get(p)?.title ?? p.split('/').pop()!.replace(/\.(md|canvas)$/i, '') }));
  }

  /** Output of the vault_search tool: top 6 sections. */
  async toolSearch(query: string, area?: string): Promise<string> {
    if (!this.index) return 'Vault Brain non attivo: nessun vault collegato.';
    const a = area && isVaultArea(area) ? area : undefined;
    const hits = await this.searchHybrid(query, a, 6);
    if (hits.length === 0) return 'Nessun risultato nel vault.';
    return hits
      .map((h, i) => `${i + 1}. ${h.path}${h.heading ? `#${h.heading}` : ''} (score ${h.score}, area ${h.area})\n   ${h.snippet}`)
      .join('\n');
  }

  // ------------------------------------------------------------ pins / exclusions
  private noteOfId(id: string): string {
    const h = id.indexOf('#');
    return h >= 0 ? id.slice(0, h) : id;
  }

  setPinned(id: string, pinned: boolean): void {
    if (pinned) {
      this.pinned.add(id);
      this.excluded.delete(this.noteOfId(id));
    } else this.pinned.delete(id);
  }

  setExcluded(id: string, excluded: boolean): void {
    const rel = this.noteOfId(id);
    if (excluded) {
      this.excluded.add(rel);
      for (const p of [...this.pinned]) if (this.noteOfId(p) === rel) this.pinned.delete(p);
    } else this.excluded.delete(rel);
  }

  // ------------------------------------------------------------ turn injection
  private async stackTerms(files: readonly string[]): Promise<string[]> {
    const root = this.o.getWorkspace().root;
    let base: string[] = [];
    if (root) {
      const cached = this.stackCache.get(root);
      if (cached) base = cached;
      else {
        base = await detectStackTerms(root).catch(() => []);
        this.stackCache.set(root, base);
      }
    }
    return [...new Set([...base, ...stackFromFiles(files)])];
  }

  /** Waits for any in-flight vault selection/indexing so the first user turn never skips the vault at startup. */
  async ensureReady(): Promise<boolean> {
    await this.chain.catch(() => undefined);
    return this.index !== null;
  }

  /** Computes the injection for one user turn. null when the Vault Brain is inactive. */
  async prepareTurn(req: TurnRequest): Promise<{ text: string; context: VaultTurnContext } | null> {
    await this.chain.catch(() => undefined);
    const index = this.index;
    const root = this.info.path;
    if (!index || !root) return null;
    const s = this.o.getSettings();
    const files = req.files ?? [];
    const areas = detectTurnAreas({ prompt: req.rankText ?? req.prompt, files, modifyingCode: req.modifyingCode });
    const briefs = new Map<VaultArea, ContextBrief | null>();
    if (this.contextScriptAllowed() && this.scriptPath) {
      const wanted = areas.filter((a) => (BRIEF_AREAS as readonly string[]).includes(a));
      const got = await Promise.all(wanted.map((a) => this.script.brief(root, this.scriptPath, a)));
      wanted.forEach((a, i) => briefs.set(a, got[i]));
    }
    const errorMatches: ErrorMatch[] = [];
    const sigs: ErrorSignature[] = [...(req.pendingErrors ?? [])];
    const fromPrompt = errorSignature(req.prompt);
    if (fromPrompt && req.prompt.length > 40 && /\n/.test(req.prompt)) sigs.push(fromPrompt);
    for (const sig of sigs.slice(0, 3)) {
      const m = lookupError(index, sig, this.excluded);
      if (m && !errorMatches.some((x) => x.path === m.path && x.heading === m.heading)) errorMatches.push(m);
    }
    const semantic = await this.semanticFor(req.rankText ?? req.prompt);
    const result = buildInjection({
      turnId: `turn-${++this.turnSeq}`,
      prompt: req.prompt,
      rankText: req.rankText,
      areas,
      index,
      stack: await this.stackTerms(files),
      budget: clampBudget(s.vaultBudgetTokens),
      pinned: this.pinned,
      excluded: this.excluded,
      briefs,
      errorMatches,
      specNotes: req.specNotes,
      semantic,
    });
    const marked = result.context.injections.map((i) => (this.pinned.has(i.id) || this.pinned.has(i.path) ? { ...i, pinned: true } : i));
    const context = { ...result.context, injections: marked };
    this.lastTurn = context;
    this.noteUsed(context.injections.map((i) => i.path));
    this.emit({ type: 'turn', context });
    return { text: result.text, context };
  }

  private noteUsed(paths: readonly string[]): void {
    const used = [...new Set(paths.filter((p) => /\.(md|canvas)$/i.test(p) && !isInWriteDir(p)))];
    if (used.length === 0) return;
    try {
      this.o.onNotesUsed?.(used);
    } catch {
      /* usage counting is best effort */
    }
  }

  /** Error-memory lookup for a failing command output (null when no signature / no match / inactive). */
  lookupErrorOutput(output: string): { text: string; path: string } | null {
    if (!this.index) return null;
    const sig = errorSignature(output);
    if (!sig) return null;
    const m = lookupError(this.index, sig, this.excluded);
    return m ? { text: formatErrorMatch(m), path: m.path } : null;
  }

  // ------------------------------------------------------------ lessons (write-back)
  listLessons(): LessonDraft[] {
    return [...this.lessons.values()].map((l) => ({ ...l }));
  }

  /** Stores a draft, notifies the UI and (with vaultAutoSaveLessons) saves it right away. */
  addLesson(draft: LessonDraft): LessonDraft {
    this.lessons.set(draft.id, draft);
    this.emit({ type: 'lesson', lesson: { ...draft } });
    if (this.o.getSettings().vaultAutoSaveLessons && this.isWritable()) {
      const saving = this.saveLesson(draft.id).catch((err: Error) => this.notice('warn', `Salvataggio automatico non riuscito: ${err.message}`));
      this.pendingSaves.add(saving);
      void saving.finally(() => this.pendingSaves.delete(saving));
    }
    return draft;
  }

  /** Number of lessons saved so far: a mark for `lessonsSavedSince`. */
  lessonLogSize(): number {
    return this.savedLessonLog.length;
  }

  /** Paths of the lessons saved after `mark` (waits for the automatic saves still in flight). */
  async lessonsSavedSince(mark: number): Promise<string[]> {
    while (this.pendingSaves.size > 0) await Promise.allSettled([...this.pendingSaves]);
    return this.savedLessonLog.slice(mark);
  }

  // ------------------------------------------------------------ plan / goal notes (write-back, only _cuckCoDe/)
  /** Exclusive create of `_cuckCoDe/<Plans|Goals>/<baseName>.md` (never overwrites: -2, -3 ...). Indexed and announced like a saved lesson. */
  async createWorkNote(dir: 'Plans' | 'Goals', baseName: string, content: string): Promise<string> {
    const root = this.info.path;
    if (!this.index || !root) throw new Error('Vault Brain non attivo: collega un vault per salvare le note.');
    if (!this.info.writable) throw new Error('Il vault non è scrivibile.');
    const rel = await writeNewNote(root, dir, baseName, content);
    await this.afterManagedWrite(rel);
    return rel;
  }

  /** Reads a plan note back (whitelisted path only). null when it does not exist or cannot be read. */
  async readManagedNote(rel: string): Promise<string | null> {
    const root = this.info.path;
    if (!this.index || !root || !isManagedNotePath(rel)) return null;
    try {
      return await fs.promises.readFile(resolveInVault(root, rel), 'utf8');
    } catch {
      return null;
    }
  }

  /** Rewrites an app-managed note (whitelist only). true when the file changed. */
  async updateManagedNote(rel: string, content: string): Promise<boolean> {
    const root = this.info.path;
    if (!this.index || !root) throw new Error('Vault Brain non attivo.');
    if (!this.info.writable) throw new Error('Il vault non è scrivibile.');
    const changed = await writeManagedNote(root, rel, content);
    if (changed) await this.afterManagedWrite(rel);
    return changed;
  }

  private async afterManagedWrite(rel: string): Promise<void> {
    await this.index?.updateFile(rel).catch(() => false);
    if (this.index) this.info = { ...this.info, ...this.index.stats };
    this.notifyWriteDir(rel);
  }

  async saveLesson(id: string): Promise<LessonDraft> {
    const draft = this.lessons.get(id);
    if (!draft) throw new Error('Bozza non trovata.');
    if (draft.savedPath) return { ...draft };
    const root = this.info.path;
    if (!this.index || !root) throw new Error('Vault Brain non attivo: collega un vault per salvare le lezioni.');
    if (!this.info.writable) throw new Error('Il vault non è scrivibile.');
    const rel = await saveLessonDraft(root, draft);
    draft.savedPath = rel;
    this.savedLessonLog.push(rel);
    await this.index.updateFile(rel).catch(() => false);
    this.info = { ...this.info, ...this.index.stats };
    this.notifyWriteDir(rel);
    this.emit({ type: 'lesson:saved', lesson: { ...draft } });
    return { ...draft };
  }

  discardLesson(id: string): void {
    if (this.lessons.delete(id)) this.emit({ type: 'lesson:discarded', id });
  }

  /** vault_propose_note: only creates a draft (never writes). */
  proposeNote(args: { category: unknown; title: unknown; content: unknown; links?: unknown }, project: string): LessonDraft {
    if (!this.index) throw new Error('Vault Brain non attivo.');
    const category = String(args.category ?? '') as LessonCategory;
    if (!['Fixes', 'Decisions', 'Sessions'].includes(category)) throw new Error('category deve essere Fixes, Decisions o Sessions.');
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const content = typeof args.content === 'string' ? args.content : '';
    if (!title) throw new Error('title mancante.');
    if (!content.trim()) throw new Error('content mancante.');
    const titles = Array.isArray(args.links) ? args.links.filter((l): l is string => typeof l === 'string').slice(0, 12) : [];
    return this.addLesson(buildProposalDraft({ category, title, content, linkNotes: this.resolveLinkTitles(titles), project }));
  }

  /** Draft links: notes opened with vault_read, then the ones injected in the latest turn; only notes that exist in the index. */
  currentLinkNotes(): LinkNote[] {
    const notes = this.index?.notes;
    if (!notes) return [];
    return linkNotesFromTurn(this.lastTurn, this.readLogNotes()).filter((n) => notes.has(n.path));
  }

  /** Note titles given by the model -> existing notes (Obsidian resolution); invented titles are dropped, never linked. */
  private resolveLinkTitles(titles: readonly string[]): LinkNote[] {
    const index = this.index;
    if (!index) return [];
    const out: LinkNote[] = [];
    for (const t of titles) {
      const rel = index.resolveLink(t.replace(/[[\]]/g, '').split('|')[0].split('#')[0]);
      const note = rel ? index.notes.get(rel) : undefined;
      if (rel && note) out.push({ path: rel, title: note.title });
    }
    return out;
  }

  // ------------------------------------------------------------ lossless archive
  async archiveTurns(head: readonly ChatMessage[], meta: ArchiveMeta): Promise<ArchiveResult> {
    const root = this.info.path;
    if (!this.canArchive() || !root || !this.index) throw new Error('Archiviazione nel vault non disponibile.');
    const res = await archiveCompaction(root, head, meta);
    for (const rel of new Set(res.turns.map((t) => t.path))) await this.index.updateFile(rel).catch(() => false);
    this.info = { ...this.info, ...this.index.stats };
    return res;
  }

  // ------------------------------------------------------------ goal audit
  /** Vault checklist items + anti-slop rules relevant to the changed files (§6.10). */
  async auditChecklist(files: readonly string[]): Promise<{ items: ChecklistItem[]; antiSlop: string[] }> {
    const index = this.index;
    const root = this.info.path;
    if (!index || !root) return { items: [], antiSlop: [] };
    const areas = detectTurnAreas({ prompt: '', files, modifyingCode: true });
    const items = extractChecklistItems(index, areas, 12);
    let antiSlop: string[] = [];
    if (areas.includes('web')) {
      const brief = this.contextScriptAllowed() && this.scriptPath ? await this.script.brief(root, this.scriptPath, 'web') : null;
      const rules = (brief?.hardRules ?? []).filter((r) => /anti-?slop|contrast|tipograf/i.test(r));
      antiSlop = (rules.length ? rules : WEB_FALLBACK_RULES).slice(0, 4).map((r) => (r.length > 300 ? `${r.slice(0, 299)}…` : r));
    }
    return { items, antiSlop };
  }

  // ------------------------------------------------------------ dropped notes / goal from note
  private async loadExternalNote(filePath: string): Promise<{ abs: string; kind: 'md' | 'canvas'; raw: string }> {
    if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) throw new Error('Percorso del file non valido.');
    if (!path.isAbsolute(filePath)) throw new Error('Serve il percorso assoluto del file trascinato.');
    const kind = /\.canvas$/i.test(filePath) ? 'canvas' : /\.md$/i.test(filePath) ? 'md' : null;
    if (!kind) throw new Error('Si possono usare solo file .md o .canvas.');
    const st = await fsp.stat(filePath).catch(() => null);
    if (!st?.isFile()) throw new Error(`File non trovato: ${filePath}`);
    if (st.size > MAX_NOTE_FILE_BYTES) throw new Error('Il file supera 1 MB.');
    return { abs: path.resolve(filePath), kind, raw: await fsp.readFile(filePath, 'utf8') };
  }

  private isInsideVaultNote(abs: string): boolean {
    const root = this.info.path;
    if (!root || !this.index) return false;
    const realRoot = realpathDeepest(path.resolve(root));
    const realAbs = realpathDeepest(abs);
    if (!isInside(realRoot, realAbs)) return false;
    const rel = path.relative(realRoot, realAbs).split(path.sep).join('/');
    return !isInWriteDir(rel);
  }

  private linkedFrom(markdown: string, selfRel: string | null): string[] {
    const index = this.index;
    if (!index) return [];
    const out: string[] = [];
    for (const l of extractWikilinks(markdown)) {
      const rel = index.resolveLink(l.target, selfRel ?? undefined);
      if (rel && rel !== selfRel && !out.includes(rel)) out.push(rel);
      if (out.length >= 6) break;
    }
    return out;
  }

  async inspectNote(filePath: string): Promise<DroppedNoteInfo> {
    const { abs, kind, raw } = await this.loadExternalNote(filePath);
    const content = readNoteContent(raw, kind, path.basename(abs).replace(/\.(md|canvas)$/i, ''));
    const selfRel = this.info.path ? vaultRelative(this.info.path, abs) : null;
    return {
      filePath: abs,
      title: content.title ?? path.basename(abs),
      kind,
      checklistItems: content.todos.length,
      insideVault: this.isInsideVaultNote(abs),
      linkedNotes: this.linkedFrom(content.markdown, selfRel).length,
    };
  }

  /** Builds the /goal specification from a dropped note (§6.10). */
  async buildGoalFromNote(filePath: string, tickInNote: boolean): Promise<GoalNoteSpec> {
    const { abs, kind, raw } = await this.loadExternalNote(filePath);
    const content = readNoteContent(raw, kind, path.basename(abs).replace(/\.(md|canvas)$/i, ''));
    const selfRel = this.info.path ? vaultRelative(this.info.path, abs) : null;
    const open = content.todos.filter((t) => !t.checked);
    const body = content.markdown.length > 8000 ? `${content.markdown.slice(0, 8000)}\n[… nota troncata …]` : content.markdown;
    return {
      goalText: `${content.title ?? 'Nota'}\n\n${body}`.trim(),
      todos: open.map((t) => t.text),
      specNotes: this.linkedFrom(content.markdown, selfRel),
      // The user's own vault notes are never modified: ticking is allowed only for notes under _cuckCoDe/ or files outside the vault.
      tick: tickInNote && open.length > 0 && !this.isInsideVaultNote(abs) ? { filePath: abs, kind, items: open.map((t) => ({ title: t.text, line: t.line, raw: t.raw })) } : null,
    };
  }

  /** Ticks the checkbox of a finished todo in the dropped note (only if its line is unchanged). */
  async tickNoteItem(tick: NonNullable<GoalNoteSpec['tick']>, title: string): Promise<boolean> {
    if (this.isInsideVaultNote(tick.filePath)) return false;
    const at = tick.items.findIndex((i) => i.title === title);
    if (at < 0) return false;
    const [item] = tick.items.splice(at, 1);
    try {
      const changed = await tickInFile(tick.filePath, tick.kind, item);
      if (changed) this.notice('info', `Spuntato nella nota: ${title}`);
      return changed;
    } catch {
      return false;
    }
  }

  /** Area of a vault path (exposed for UI/tools). */
  areaOf(rel: string): VaultArea {
    return areaOfPath(rel, this.index?.areaOverrides);
  }
}
