// Persistent cross-project & cross-chat memory: structured JSON source of truth (`memory.json`)
// + linked, trust-labelled Obsidian notes under `<vault>/_cuckCoDe/` (see MemoryVaultSync / vault/memory-notes.ts).
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  AssistantMessage,
  MemoryCategory,
  MemoryChatEntry,
  MemoryFact,
  MemoryProjectEntry,
  MemoryScope,
  MemorySearchHit,
  MemorySnapshot,
  MemorySource,
  ToolMessage,
  UserMessage,
} from '../../shared/types';
import { detectStackTerms } from '../vault/areas';
import { tokenize } from '../vault/bm25';
import { commandCore, errorSignature, isVerificationCommand, jaccard, JACCARD_THRESHOLD, normalizeCommandForm } from '../vault/error-memory';
import { assignHubNames, isMemoryCategory, MEMORY_CATEGORIES, sourceOf } from '../vault/memory-notes';
import { isValidChatId, normalizeProjectKey, projectDirName, sameProject, type ChatFile } from './chat-store';

export { MEMORY_CATEGORIES };
const MAX_FACTS = 600;
const MAX_CHATS = 600;
const MAX_PROJECTS = 150;
const MAX_FACT_CHARS = 600;
const MAX_SUMMARY_CHARS = 520;
const MAX_READ_CHAT_CHARS = 8500;
const DEDUP_JACCARD_THRESHOLD = 0.72;
const MAX_VAULT_NOTES = 40;
const MAX_VERIFIED_COMMANDS = 6;
const STALE_CHECK_MS = 3000;
const MODEL_FACT_LABEL = '[da verificare — controlla nel codice prima di usarlo]';
const SOURCE_RANK: Record<MemorySource, number> = { user: 0, verified: 1, model: 2 };

interface MemoryFile {
  version: 1;
  updatedAt: number;
  facts: MemoryFact[];
  projects: MemoryProjectEntry[];
  chats: MemoryChatEntry[];
  /** Last content written for each managed Vault note (vault-relative path): used to detect edits made in Obsidian. */
  vaultNotes?: Record<string, VaultNoteRecord>;
}

/** sha256 of the note as last written by the app + the block ids of the facts it contained (only those can be "deleted" by the user). */
export interface VaultNoteRecord {
  hash: string;
  ids: string[];
}

export interface MemoryServiceOptions {
  /** Absolute path to `memory.json` (e.g. `<userData>/memory.json`). */
  filePath: string;
  /** Optional directory containing `<sha1>/<chatId>.json` files to index automatically. */
  chatsDir?: string;
  /** Known project roots from settings (used during full sync). */
  getKnownProjects?: () => string[];
  onChanged?: () => void;
  /** Called (without a write) when Vault note usage counts changed: the Vault sync batches them into its debounced run. */
  onVaultNotesUsed?: () => void;
}

export interface AddFactInput {
  category?: unknown;
  text: string;
  scope?: MemoryScope;
  projectRoot?: string | null;
  sourceChatId?: string | null;
  errorKey?: string;
  errorSignature?: string;
  files?: readonly string[];
  pinned?: boolean;
  /** Trust label. Omitted = 'model'. */
  source?: MemorySource;
}

function emptyFile(): MemoryFile {
  return { version: 1, updatedAt: Date.now(), facts: [], projects: [], chats: [] };
}

function squash(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const isCategory = isMemoryCategory;

/** Trust label for facts saved before labels existed: conservative, only flows we know were verified/explicit keep their rank. */
function legacySource(f: MemoryFact): MemorySource {
  if (f.category === 'fix' && f.errorKey) return 'verified';
  if (f.pinned) return 'user';
  if (f.text.startsWith('Goal completato:')) return 'verified';
  return 'model';
}

function cleanFact(f: MemoryFact): MemoryFact {
  const out: MemoryFact = { ...f };
  if (out.source !== 'user' && out.source !== 'verified' && out.source !== 'model') out.source = legacySource(out);
  const sup = out.superseded;
  if (sup && !((sup.reason === 'missing-files' || sup.reason === 'user') && typeof sup.at === 'number')) delete out.superseded;
  return out;
}

function cleanVaultNotes(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const entries = Object.entries(v as Record<string, unknown>).filter(([k, n]) => k.length > 0 && typeof n === 'number' && Number.isFinite(n) && n > 0);
  return entries.length ? Object.fromEntries(entries.slice(0, MAX_VAULT_NOTES)) as Record<string, number> : undefined;
}

function cleanVerifiedCommands(v: unknown): Array<{ command: string; at: number }> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((c): c is { command: string; at: number } => !!c && typeof c.command === 'string' && c.command.length > 0 && c.command.length <= 200 && typeof c.at === 'number' && Number.isFinite(c.at))
    .slice(0, MAX_VERIFIED_COMMANDS)
    .map((c) => ({ command: c.command, at: c.at }));
  return out.length ? out : undefined;
}

function cleanVaultRecords(v: unknown): Record<string, VaultNoteRecord> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, VaultNoteRecord> = {};
  for (const [k, r] of Object.entries(v as Record<string, unknown>)) {
    const rec = r as Partial<VaultNoteRecord> | null;
    if (!k.startsWith('_cuckCoDe/') || !rec || typeof rec.hash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.hash) || !Array.isArray(rec.ids)) continue;
    out[k] = { hash: rec.hash, ids: rec.ids.filter((i): i is string => typeof i === 'string' && /^m-[0-9a-f]{8}$/.test(i)) };
  }
  return out;
}

function stripAgentBanners(output: string): string {
  return String(output ?? '')
    .replace(/\[output del tool[^\]]*\]\s*/gi, '')
    .replace(/\[(?:NON SEMPLIFICARE|PASSA ALLE MODIFICHE REALI|CAMBIA STRATEGIA|VERIFICA OBBLIGATORIA)[^\]]*\][\s\S]*?(?=\n\n|$)/gi, '')
    .trim();
}

function firstUsefulErrorLine(output: string): string {
  const cleaned = stripAgentBanners(output);
  const sig = errorSignature(cleaned) ?? errorSignature(output);
  if (sig?.text) return squash(sig.text, 120);
  const line = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return squash(line ?? 'fallito', 120);
}

/** Deterministic, zero-GPU summary extracted from a saved ChatFile (requests, outcome, edits, failed attempts, verified builds). */
export function summarizeChatFile(file: ChatFile): MemoryChatEntry {
  const userMsgs = file.ui.filter((m): m is UserMessage => m.kind === 'user');
  const asstMsgs = file.ui.filter((m): m is AssistantMessage => m.kind === 'assistant' && m.text.trim() !== '');
  const toolMsgs = file.ui.filter((m): m is ToolMessage => m.kind === 'tool');
  const modified = new Set<string>();
  const readOnly = new Set<string>();
  const failedMap = new Map<string, string>();
  const verifiedSet = new Set<string>();

  for (const t of toolMsgs) {
    if (t.filePath && (t.tool === 'write_file' || t.tool === 'edit_file')) {
      modified.add(t.filePath.replace(/\\/g, '/'));
    } else if (t.filePath && t.tool === 'read_file') {
      readOnly.add(t.filePath.replace(/\\/g, '/'));
    } else if (t.tool === 'run_command') {
      const cmdRaw = typeof t.args?.command === 'string' ? t.args.command : t.title.replace(/^run_command\s+/i, '');
      const cmd = squash(cmdRaw, 90);
      if (!cmd) continue;
      if (t.status === 'error') {
        const err = firstUsefulErrorLine(t.output || '');
        const key = `${cmd.toLowerCase()}::${err.toLowerCase().slice(0, 40)}`;
        if (!failedMap.has(key)) failedMap.set(key, `${cmd} → ${err}`);
      } else if (t.status === 'done') {
        verifiedSet.add(cmd);
      }
    }
  }

  const filesModified = [...modified].slice(0, 16);
  const filesTouched = [...modified, ...[...readOnly].filter((f) => !modified.has(f))].slice(0, 16);
  const failedAttempts = [...failedMap.values()].slice(-6);
  const verifiedCommands = [...verifiedSet].slice(-4);
  const completedTodos = (file.todos ?? [])
    .filter((t) => t.status === 'done')
    .map((t) => squash(t.title, 80))
    .slice(0, 6);

  const firstUser = squash(userMsgs[0]?.text ?? file.title ?? '', 160);
  const lastUser = userMsgs.length > 1 ? squash(userMsgs[userMsgs.length - 1]?.text ?? '', 120) : '';
  const lastAsst = squash(asstMsgs[asstMsgs.length - 1]?.text ?? '', 210);
  const summaryParts = [
    firstUser ? `Richiesta: ${firstUser}` : '',
    lastUser && lastUser.toLowerCase() !== firstUser.toLowerCase() ? `Ultimo focus: ${lastUser}` : '',
    lastAsst ? `Esito: ${lastAsst}` : '',
    file.goal?.text ? `Goal (${file.goal.phase}): ${squash(file.goal.text, 100)}` : '',
    failedAttempts.length ? `Errori visti: ${squash(failedAttempts[failedAttempts.length - 1], 110)}` : '',
  ].filter(Boolean);

  return {
    chatId: file.id,
    projectRoot: file.projectRoot,
    projectName: path.basename(file.projectRoot) || file.projectRoot,
    title: file.title || 'Nuova chat',
    summary: squash(summaryParts.join(' · '), MAX_SUMMARY_CHARS),
    filesTouched,
    ...(filesModified.length ? { filesModified } : {}),
    ...(failedAttempts.length ? { failedAttempts } : {}),
    ...(verifiedCommands.length ? { verifiedCommands } : {}),
    ...(completedTodos.length ? { completedTodos } : {}),
    messageCount: userMsgs.length + asstMsgs.length,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
  };
}

function scoreText(queryTerms: string[], haystack: string, boost = 1): number {
  if (queryTerms.length === 0) return boost;
  const hayTokens = new Set(tokenize(haystack));
  const low = haystack.toLowerCase();
  let matched = 0;
  for (const q of queryTerms) {
    if (hayTokens.has(q)) matched += 1.2;
    else if (low.includes(q)) matched += 0.7;
  }
  if (matched === 0) return 0;
  return (matched / queryTerms.length) * boost;
}

/** Recall scorer for natural-language prompts: normalizes by at most 4 terms so long prompts still surface exact technical/file matches. */
function scoreRecall(queryTerms: string[], haystack: string, boost = 1): number {
  if (queryTerms.length === 0) return 0;
  const hayTokens = new Set(tokenize(haystack));
  const low = haystack.toLowerCase();
  let matched = 0;
  let hits = 0;
  for (const q of queryTerms) {
    if (q.length < 2) continue;
    if (hayTokens.has(q)) {
      matched += q.length >= 5 ? 1.4 : 1.0;
      hits++;
    } else if (q.length >= 4 && low.includes(q)) {
      matched += 0.8;
      hits++;
    }
  }
  if (hits === 0) return 0;
  const denom = Math.max(1, Math.min(queryTerms.length, 4));
  return (matched / denom) * boost;
}

export class MemoryService {
  private data: MemoryFile;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private lastMirrorPath: string | null = null;
  private vaultNotesDirty = false;
  private readonly lastStaleCheck = new Map<string, number>();

  constructor(private readonly opts: MemoryServiceOptions) {
    this.data = this.loadSync();
  }

  private loadSync(): MemoryFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.filePath, 'utf8')) as Partial<MemoryFile>;
      if (!raw || typeof raw !== 'object' || raw.version !== 1) return emptyFile();
      return {
        version: 1,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
        facts: Array.isArray(raw.facts) ? raw.facts.filter((f) => f && typeof f.id === 'string' && typeof f.text === 'string').slice(0, MAX_FACTS).map(cleanFact) : [],
        projects: Array.isArray(raw.projects)
          ? raw.projects
              .filter((p) => p && typeof p.root === 'string')
              .slice(0, MAX_PROJECTS)
              .map((p) => {
                const { vaultNotes: _drop, verifiedCommands: _dropCmds, ...rest } = p;
                const vaultNotes = cleanVaultNotes(p.vaultNotes);
                const verifiedCommands = cleanVerifiedCommands(p.verifiedCommands);
                return { ...rest, ...(vaultNotes ? { vaultNotes } : {}), ...(verifiedCommands ? { verifiedCommands } : {}) };
              })
          : [],
        chats: Array.isArray(raw.chats) ? raw.chats.filter((c) => c && typeof c.chatId === 'string').slice(0, MAX_CHATS) : [],
        vaultNotes: cleanVaultRecords(raw.vaultNotes),
      };
    } catch {
      return emptyFile();
    }
  }

  getSnapshot(): MemorySnapshot {
    return {
      filePath: this.opts.filePath,
      vaultMirrorPath: this.lastMirrorPath,
      updatedAt: this.data.updatedAt,
      facts: this.data.facts.map((f) => ({ ...f })),
      projects: this.data.projects.map((p) => ({
        ...p,
        stack: [...p.stack],
        keyFiles: [...p.keyFiles],
        ...(p.vaultNotes ? { vaultNotes: { ...p.vaultNotes } } : {}),
        ...(p.verifiedCommands ? { verifiedCommands: p.verifiedCommands.map((c) => ({ ...c })) } : {}),
      })),
      chats: this.data.chats.map((c) => ({ ...c, filesTouched: [...c.filesTouched] })),
    };
  }

  /** Adds (or semantically deduplicates/updates) a persistent memory fact. `source` defaults to 'model' (never trusted by default). */
  async addFact(input: AddFactInput): Promise<MemoryFact> {
    const fact = this.upsertFact(input);
    await this.persist();
    return { ...fact };
  }

  /** In-memory add/dedup (no persist): the stronger trust label (user > verified > model) wins when a fact is updated. */
  private upsertFact(input: AddFactInput): MemoryFact {
    const source: MemorySource | undefined = input.source;
    const clean = squash(String(input.text ?? ''), MAX_FACT_CHARS);
    if (!clean) throw new Error('Testo della memoria vuoto.');
    const category: MemoryCategory = isCategory(input.category) ? input.category : 'fact';
    const scope: MemoryScope = input.scope === 'project' && input.projectRoot ? 'project' : input.scope === 'global' ? 'global' : input.projectRoot ? 'project' : 'global';
    const projectRoot = scope === 'project' ? (input.projectRoot ?? null) : null;
    const files = input.files?.length
      ? [...new Set(input.files.map((f) => f.replace(/\\/g, '/').trim()).filter(Boolean))].slice(0, 10)
      : undefined;
    const now = Date.now();
    const norm = clean.toLowerCase();
    const newTokens = [...new Set(tokenize(clean))];

    const sameScope = (f: MemoryFact): boolean =>
      f.scope === scope && (scope === 'global' || (Boolean(f.projectRoot && projectRoot) && sameProject(f.projectRoot!, projectRoot!)));

    let existing = this.data.facts.find((f) => sameScope(f) && f.text.toLowerCase() === norm);
    const exactMatch = Boolean(existing);
    if (!existing && input.errorKey) {
      existing = this.data.facts.find((f) => sameScope(f) && f.category === 'fix' && f.errorKey === input.errorKey);
    }
    if (!existing && newTokens.length >= 4) {
      let bestSim = 0;
      for (const f of this.data.facts) {
        if (!sameScope(f) || f.category !== category) continue;
        const sim = jaccard(newTokens, [...new Set(tokenize(f.text))]);
        if (sim >= DEDUP_JACCARD_THRESHOLD && sim > bestSim) {
          bestSim = sim;
          existing = f;
        }
      }
    }

    if (existing) {
      // A weaker source (e.g. the model) never rewrites the text/category/pin of a fact vouched for by a stronger one.
      const weaker = SOURCE_RANK[source ?? 'model'] > SOURCE_RANK[sourceOf(existing)];
      if (!weaker) existing.category = category;
      if (!exactMatch && !weaker) existing.text = clean;
      existing.updatedAt = now;
      existing.hitCount = (existing.hitCount ?? 1) + 1;
      existing.lastUsedAt = now;
      if (input.sourceChatId) existing.sourceChatId = input.sourceChatId;
      if (input.errorKey) existing.errorKey = input.errorKey;
      if (input.errorSignature) existing.errorSignature = input.errorSignature;
      if (files?.length) existing.files = [...new Set([...files, ...(existing.files ?? [])])].slice(0, 12);
      if (input.pinned !== undefined && !weaker) existing.pinned = input.pinned;
      if (source && SOURCE_RANK[source] < SOURCE_RANK[sourceOf(existing)]) existing.source = source;
      else if (!existing.source) existing.source = source ?? 'model';
      return existing;
    }

    const fact: MemoryFact = {
      id: randomUUID(),
      scope,
      projectRoot,
      category,
      text: clean,
      sourceChatId: input.sourceChatId ?? null,
      createdAt: now,
      updatedAt: now,
      hitCount: 1,
      lastUsedAt: now,
      source: source ?? 'model',
      ...(input.errorKey ? { errorKey: input.errorKey } : {}),
      ...(input.errorSignature ? { errorSignature: input.errorSignature } : {}),
      ...(files?.length ? { files } : {}),
      ...(input.pinned ? { pinned: true } : {}),
    };
    this.data.facts.unshift(fact);
    if (this.data.facts.length > MAX_FACTS) {
      // Keep pinned facts and highest-utility recent facts when trimming at capacity
      this.data.facts.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt));
      this.data.facts.length = MAX_FACTS;
    }
    return fact;
  }

  /** Stores a verified error -> fix lesson directly in persistent memory (works even without an Obsidian Vault). */
  async recordVerifiedFix(input: {
    errorKey: string;
    errorSignature: string;
    rootCause: string;
    verifiedFix: string;
    command: string;
    files: readonly string[];
    projectRoot: string | null;
    sourceChatId?: string | null;
  }): Promise<MemoryFact> {
    const filePart = input.files.length ? ` [file: ${input.files.slice(0, 4).join(', ')}]` : '';
    const cmdPart = input.command ? ` [cmd: ${squash(input.command, 60)}]` : '';
    const text = `Errore (${squash(input.errorSignature, 120)}): ${squash(input.rootCause, 160)} → Fix verificato: ${squash(input.verifiedFix, 180)}${filePart}${cmdPart}`;
    return this.addFact({
      category: 'fix',
      text,
      scope: input.projectRoot ? 'project' : 'global',
      projectRoot: input.projectRoot,
      sourceChatId: input.sourceChatId ?? null,
      errorKey: input.errorKey,
      errorSignature: input.errorSignature,
      files: input.files,
      source: 'verified',
    });
  }

  /** Looks up a failing command output against persisted `fix` facts (O(1) key match or Jaccard similarity). */
  lookupErrorOutput(output: string, activeProjectRoot: string | null): { fact: MemoryFact; text: string } | null {
    const sig = errorSignature(output);
    if (!sig) return null;
    let best: { fact: MemoryFact; score: number } | null = null;
    for (const f of this.data.facts) {
      if (f.category !== 'fix' || f.superseded) continue;
      const projBonus =
        activeProjectRoot && f.projectRoot && sameProject(f.projectRoot, activeProjectRoot) ? 0.15 : f.scope === 'global' ? 0.05 : 0;
      if (f.errorKey && f.errorKey === sig.key) {
        const s = 1 + projBonus;
        if (!best || s > best.score) best = { fact: f, score: s };
        continue;
      }
      const refText = f.errorSignature || f.text;
      const refTokens = [...new Set(tokenize(refText.toLowerCase()).filter((t) => t !== 'path' && t !== 'hex'))];
      const j = jaccard(sig.tokens, refTokens);
      if (j >= JACCARD_THRESHOLD) {
        const s = j + projBonus;
        if (!best || s > best.score) best = { fact: f, score: s };
      }
    }
    if (!best) return null;
    best.fact.hitCount = (best.fact.hitCount ?? 1) + 1;
    best.fact.lastUsedAt = Date.now();
    const where = best.fact.projectRoot ? path.basename(best.fact.projectRoot) : 'globale';
    const label = sourceOf(best.fact) === 'model' ? `${MODEL_FACT_LABEL} ` : '';
    const text = squash(`[Memoria errori persistente · ${where}] ${label}${best.fact.text}`, 1000);
    return { fact: { ...best.fact }, text };
  }

  async deleteFact(id: string): Promise<void> {
    const before = this.data.facts.length;
    this.data.facts = this.data.facts.filter((f) => f.id !== id);
    if (this.data.facts.length !== before) await this.persist();
  }

  /** Indexes or updates one saved ChatFile and its project entry. */
  async recordChat(file: ChatFile): Promise<void> {
    if (!file.projectRoot || !file.id) return;
    const entry = summarizeChatFile(file);
    this.upsertChat(entry);
    await this.upsertProject(file.projectRoot, entry.filesTouched, entry.updatedAt);
    await this.persist();
  }

  /** Removes a deleted chat from the memory catalog. */
  async removeChat(projectRoot: string, chatId: string): Promise<void> {
    const before = this.data.chats.length;
    this.data.chats = this.data.chats.filter((c) => !(c.chatId === chatId && sameProject(c.projectRoot, projectRoot)));
    if (this.data.chats.length !== before) {
      this.recountProjectChats(projectRoot);
      await this.persist();
    }
  }

  /** Full sync from disk: scans all existing ChatStore files + known projects and refreshes memory.json + Vault mirror. */
  async syncFromDisk(): Promise<MemorySnapshot> {
    const dir = this.opts.chatsDir;
    const seenKeys = new Set<string>();
    const projectSet = new Map<string, string>();
    for (const p of this.opts.getKnownProjects?.() ?? []) {
      if (p) projectSet.set(normalizeProjectKey(p), p);
    }

    if (dir) {
      const subdirs = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const sd of subdirs) {
        if (!sd.isDirectory()) continue;
        const fullSub = path.join(dir, sd.name);
        const files = await fsp.readdir(fullSub).catch(() => []);
        for (const name of files) {
          if (!name.endsWith('.json')) continue;
          try {
            const parsed = JSON.parse(await fsp.readFile(path.join(fullSub, name), 'utf8')) as Partial<ChatFile>;
            if (!parsed || parsed.version !== 1 || !parsed.id || !parsed.projectRoot || !Array.isArray(parsed.ui)) continue;
            const entry = summarizeChatFile(parsed as ChatFile);
            this.upsertChat(entry);
            seenKeys.add(`${normalizeProjectKey(entry.projectRoot)}::${entry.chatId}`);
            projectSet.set(normalizeProjectKey(entry.projectRoot), entry.projectRoot);
          } catch {
            /* skip malformed chat file */
          }
        }
      }
      // Remove stale entries whose chat file was deleted from disk
      this.data.chats = this.data.chats.filter((c) => seenKeys.has(`${normalizeProjectKey(c.projectRoot)}::${c.chatId}`));
    }

    for (const root of projectSet.values()) {
      const projectChats = this.data.chats.filter((c) => sameProject(c.projectRoot, root));
      const keyFiles = [...new Set(projectChats.flatMap((c) => c.filesTouched))].slice(0, 16);
      const lastActiveAt = projectChats.reduce((m, c) => Math.max(m, c.updatedAt), 0) || Date.now();
      await this.upsertProject(root, keyFiles, lastActiveAt);
    }
    this.data.projects.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    this.data.chats.sort((a, b) => b.updatedAt - a.updatedAt);
    await this.persist();
    return this.getSnapshot();
  }

  /** Searches facts, projects and past chats (ranked by relevance + active project boost). */
  search(query: string, activeProjectRoot?: string | null, limit = 12): MemorySearchHit[] {
    const q = (query ?? '').trim();
    const terms = q ? tokenize(q) : [];
    const hits: MemorySearchHit[] = [];

    for (const f of this.data.facts) {
      if (f.superseded) continue;
      const projBoost = f.scope === 'global' ? 1.15 : activeProjectRoot && f.projectRoot && sameProject(f.projectRoot, activeProjectRoot) ? 1.35 : 0.9;
      const s = scoreText(terms, `${f.category} ${f.text} ${f.projectRoot ?? ''}`, projBoost);
      if (s > 0) {
        hits.push({
          kind: 'fact',
          id: f.id,
          title: `${f.category} (${f.scope === 'global' ? 'globale' : path.basename(f.projectRoot ?? '')})`,
          text: f.text,
          projectRoot: f.projectRoot,
          category: f.category,
          updatedAt: f.updatedAt,
          score: Math.round(s * 100) / 100,
        });
      }
    }
    for (const p of this.data.projects) {
      const boost = activeProjectRoot && sameProject(p.root, activeProjectRoot) ? 1.25 : 0.95;
      const hay = `${p.name} ${p.root} ${p.stack.join(' ')} ${p.summary} ${p.keyFiles.join(' ')}`;
      const s = scoreText(terms, hay, boost);
      if (s > 0) {
        hits.push({
          kind: 'project',
          id: p.root,
          title: `Progetto: ${p.name}`,
          text: [p.stack.length ? `Stack: ${p.stack.join(', ')}` : '', p.summary, `${p.chatCount} chat`].filter(Boolean).join(' · '),
          projectRoot: p.root,
          updatedAt: p.lastActiveAt,
          score: Math.round(s * 100) / 100,
        });
      }
    }
    for (const c of this.data.chats) {
      const boost = activeProjectRoot && sameProject(c.projectRoot, activeProjectRoot) ? 1.2 : 0.9;
      const hay = `${c.title} ${c.projectName} ${c.summary} ${c.filesTouched.join(' ')} ${(c.failedAttempts ?? []).join(' ')} ${(c.completedTodos ?? []).join(' ')}`;
      const s = scoreText(terms, hay, boost);
      if (s > 0) {
        hits.push({
          kind: 'chat',
          id: c.chatId,
          title: `${c.title} (${c.projectName})`,
          text: c.summary || `${c.messageCount} messaggi`,
          projectRoot: c.projectRoot,
          chatId: c.chatId,
          updatedAt: c.updatedAt,
          score: Math.round(s * 100) / 100,
        });
      }
    }

    return hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt).slice(0, limit);
  }

  private sortFactsForPrompt(facts: MemoryFact[]): MemoryFact[] {
    const catWeight: Record<MemoryCategory, number> = {
      preference: 5,
      convention: 4,
      architecture: 4,
      decision: 3,
      fix: 3,
      fact: 2,
    };
    return [...facts].sort((a, b) => {
      const tierDiff = SOURCE_RANK[sourceOf(a)] - SOURCE_RANK[sourceOf(b)];
      if (tierDiff) return tierDiff;
      const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      if (pinDiff) return pinDiff;
      const scoreA = (catWeight[a.category] ?? 1) + Math.min(4, (a.hitCount ?? 1) * 0.5);
      const scoreB = (catWeight[b.category] ?? 1) + Math.min(4, (b.hitCount ?? 1) * 0.5);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt);
    });
  }

  private basePromptSelection(activeProjectRoot: string | null, currentChatId?: string | null) {
    const globalFacts = this.sortFactsForPrompt(this.data.facts.filter((f) => f.scope === 'global' && !f.superseded)).slice(0, 10);
    const projectFacts = activeProjectRoot
      ? this.sortFactsForPrompt(
          this.data.facts.filter((f) => f.scope === 'project' && !f.superseded && f.projectRoot && sameProject(f.projectRoot, activeProjectRoot)),
        ).slice(0, 12)
      : [];
    const recentProjectChats = activeProjectRoot
      ? this.data.chats
          .filter((c) => sameProject(c.projectRoot, activeProjectRoot) && c.chatId !== currentChatId)
          .slice(0, 5)
      : this.data.chats.filter((c) => c.chatId !== currentChatId).slice(0, 5);
    const otherProjects = this.data.projects
      .filter((p) => !activeProjectRoot || !sameProject(p.root, activeProjectRoot))
      .slice(0, 6);
    return { globalFacts, projectFacts, recentProjectChats, otherProjects };
  }

  /** Compact `<agent_memory>` context block injected once into the stable system prompt (~400-750 tokens max). */
  buildPromptBlock(activeProjectRoot: string | null, currentChatId?: string | null): string {
    this.refreshStaleness(activeProjectRoot, false);
    const { globalFacts, projectFacts, recentProjectChats, otherProjects } = this.basePromptSelection(activeProjectRoot, currentChatId);
    const verified = activeProjectRoot ? (this.data.projects.find((p) => sameProject(p.root, activeProjectRoot))?.verifiedCommands ?? []) : [];
    if (!globalFacts.length && !projectFacts.length && !recentProjectChats.length && !otherProjects.length && !verified.length) return '';

    const lines: string[] = [
      '<agent_memory>',
      'Memoria persistente locale dell’utente (progetti, chat passate, errori già visti, preferenze e decisioni). Usa `memory_search` / `memory_list_chats` / `memory_read_chat(chat_id)` per ispezionare dettagli precisi di chat passate senza rifare indagini lunghe, e `memory_save` per fissare nuove decisioni, vincoli, toolchain o cause radice.',
    ];
    if (globalFacts.length) {
      lines.push('Preferenze e fatti globali:');
      for (const f of globalFacts) lines.push(`- ${this.factPrefix(f)}[${f.category}] ${f.text}`);
    }
    if (projectFacts.length) {
      lines.push('Memoria del progetto attivo:');
      for (const f of projectFacts) {
        const files = f.files?.length ? ` (file: ${f.files.slice(0, 3).join(', ')})` : '';
        lines.push(`- ${this.factPrefix(f)}[${f.category}] ${f.text}${files}`);
      }
    }
    if (verified.length) {
      // the project's own checks, seen passing: the model verifies with these instead of guessing a command
      lines.push(`Comandi di verifica già riusciti in questo progetto: ${verified.slice(0, 4).map((c) => `\`${c.command}\``).join(', ')}`);
    }
    if (recentProjectChats.length) {
      lines.push('Chat recenti in questo progetto (puoi aprire i dettagli con `memory_read_chat`):');
      for (const c of recentProjectChats) {
        const day = new Date(c.updatedAt).toISOString().slice(0, 10);
        const mod = c.filesModified?.length ? c.filesModified : c.filesTouched;
        const files = mod.length ? ` | file: ${mod.slice(0, 4).join(', ')}` : '';
        const fails = c.failedAttempts?.length ? ` | falliti: ${squash(c.failedAttempts[0], 90)}` : '';
        lines.push(`- ${day} [chat_id=${c.chatId}] «${c.title}»: ${squash(c.summary, 170)}${files}${fails}`);
      }
    }
    if (otherProjects.length) {
      lines.push(
        `Altri progetti noti: ${otherProjects.map((p) => `${p.name}${p.stack.length ? ` [${p.stack.slice(0, 3).join('/')}]` : ''} (${p.chatCount} chat)`).join(', ')}`,
      );
    }
    lines.push('</agent_memory>');
    return lines.join('\n');
  }

  /**
   * Per-turn contextual recall injected transiently on the latest user message (0 GPU, KV-cache friendly).
   * Pulls relevant older facts (beyond the top 10/12 in the base prompt) and past chats matching the prompt or active files.
   */
  buildTurnRecall(
    query: string,
    activeProjectRoot: string | null,
    currentChatId?: string | null,
    activeFiles: readonly string[] = [],
  ): string {
    const q = [query, ...activeFiles].join(' ').trim();
    const terms = tokenize(q);
    if (terms.length === 0) return '';
    this.refreshStaleness(activeProjectRoot, true);

    const base = this.basePromptSelection(activeProjectRoot, currentChatId);
    const baseFactIds = new Set([...base.globalFacts, ...base.projectFacts].map((f) => f.id));
    const baseChatIds = new Set(base.recentProjectChats.map((c) => c.chatId));
    const activeFileSet = new Set(activeFiles.map((f) => path.basename(f).toLowerCase()));

    const extraFacts: Array<{ fact: MemoryFact; score: number }> = [];
    for (const f of this.data.facts) {
      if (baseFactIds.has(f.id) || f.superseded) continue;
      let boost = f.scope === 'global' ? 1.1 : activeProjectRoot && f.projectRoot && sameProject(f.projectRoot, activeProjectRoot) ? 1.45 : 0.85;
      if (f.category === 'fix' || f.category === 'architecture' || f.category === 'decision') boost += 0.2;
      const fileHit = Boolean(f.files?.some((ff) => activeFileSet.has(path.basename(ff).toLowerCase())));
      if (fileHit) boost += 0.6;
      const hay = `${f.category} ${f.text} ${(f.files ?? []).join(' ')} ${f.errorSignature ?? ''}`;
      const s = scoreRecall(terms, hay, boost) + (fileHit ? 0.5 : 0);
      if (s >= 0.45) extraFacts.push({ fact: f, score: s });
    }
    extraFacts.sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt);

    const extraChats: Array<{ chat: MemoryChatEntry; score: number }> = [];
    for (const c of this.data.chats) {
      if (c.chatId === currentChatId || baseChatIds.has(c.chatId)) continue;
      let boost = activeProjectRoot && sameProject(c.projectRoot, activeProjectRoot) ? 1.35 : 0.85;
      const allFiles = [...(c.filesModified ?? []), ...c.filesTouched];
      const fileHit = allFiles.some((ff) => activeFileSet.has(path.basename(ff).toLowerCase()));
      if (fileHit) boost += 0.5;
      const hay = `${c.title} ${c.summary} ${allFiles.join(' ')} ${(c.failedAttempts ?? []).join(' ')} ${(c.verifiedCommands ?? []).join(' ')}`;
      const s = scoreRecall(terms, hay, boost) + (fileHit ? 0.4 : 0);
      if (s >= 0.45) extraChats.push({ chat: c, score: s });
    }
    extraChats.sort((a, b) => b.score - a.score || b.chat.updatedAt - a.chat.updatedAt);

    const topFacts = extraFacts
      .slice(0, 5)
      .map((e, i) => ({ ...e, i }))
      .sort((a, b) => SOURCE_RANK[sourceOf(a.fact)] - SOURCE_RANK[sourceOf(b.fact)] || a.i - b.i);
    const topChats = extraChats.slice(0, 3);
    if (topFacts.length === 0 && topChats.length === 0) return '';

    const now = Date.now();
    const lines: string[] = ['<memory_recall>', 'Ricordi pertinenti a questo messaggio recuperati da sessioni precedenti:'];
    for (const { fact } of topFacts) {
      fact.hitCount = (fact.hitCount ?? 1) + 1;
      fact.lastUsedAt = now;
      const files = fact.files?.length ? ` (file: ${fact.files.slice(0, 3).join(', ')})` : '';
      lines.push(`- ${this.factPrefix(fact)}[${fact.category}] ${fact.text}${files}`);
    }
    for (const { chat } of topChats) {
      const day = new Date(chat.updatedAt).toISOString().slice(0, 10);
      const fails = chat.failedAttempts?.length ? ` | errori già visti: ${chat.failedAttempts.slice(0, 2).join('; ')}` : '';
      lines.push(`- Chat passata ${day} [chat_id=${chat.chatId}] «${chat.title}»: ${squash(chat.summary, 180)}${fails}`);
    }
    if (topChats.length > 0) {
      lines.push('Usa `memory_read_chat({ chat_id })` per leggere i dettagli esatti di una chat passata.');
    }
    lines.push('</memory_recall>');
    return lines.join('\n');
  }

  /** Reads a persisted past chat from `chatsDir` (read-only, bounded, optional keyword filter) so Qwen4 can inspect exact past debug turns. */
  async readChatTranscript(chatId: string, opts: { query?: string; maxMessages?: number } = {}): Promise<string> {
    if (!isValidChatId(chatId)) throw new Error(`chat_id non valido: ${chatId}`);
    const dir = this.opts.chatsDir;
    if (!dir) return 'Archivio chat non disponibile in questo contesto.';

    const entry = this.data.chats.find((c) => c.chatId === chatId) ?? null;
    const candidates: string[] = [];
    if (entry) {
      candidates.push(path.join(dir, projectDirName(entry.projectRoot), `${chatId}.json`));
    }
    if (candidates.length === 0 || !fs.existsSync(candidates[0])) {
      const subdirs = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const sd of subdirs) {
        if (!sd.isDirectory()) continue;
        const p = path.join(dir, sd.name, `${chatId}.json`);
        if (fs.existsSync(p)) {
          candidates.unshift(p);
          break;
        }
      }
    }

    let chat: ChatFile | null = null;
    for (const file of candidates) {
      try {
        const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<ChatFile>;
        if (parsed && parsed.version === 1 && parsed.id === chatId && Array.isArray(parsed.ui)) {
          chat = parsed as ChatFile;
          break;
        }
      } catch {
        /* try next candidate */
      }
    }
    if (!chat) return `Chat "${chatId}" non trovata su disco.`;

    const maxMsgs = Math.min(30, Math.max(4, Math.trunc(Number(opts.maxMessages) || 14)));
    const qTerms = opts.query?.trim() ? tokenize(opts.query.trim()) : [];

    type RenderedTurn = { idx: number; kind: 'user' | 'assistant' | 'tool'; text: string; important: boolean };
    const rendered: RenderedTurn[] = [];
    for (let i = 0; i < chat.ui.length; i++) {
      const m = chat.ui[i];
      if (m.kind === 'user') {
        rendered.push({ idx: i, kind: 'user', text: `[UTENTE] ${squash(m.text, 500)}`, important: true });
      } else if (m.kind === 'assistant' && m.text.trim()) {
        rendered.push({ idx: i, kind: 'assistant', text: `[ASSISTENTE] ${squash(m.text, 700)}`, important: true });
      } else if (m.kind === 'tool') {
        if (m.tool === 'run_command' || m.tool === 'edit_file' || m.tool === 'write_file' || m.tool === 'memory_save' || m.status === 'error') {
          const cleanOut = stripAgentBanners(m.output || '');
          const outPreview = m.status === 'error' ? squash(cleanOut, 380) : squash(cleanOut, 180);
          const tag = m.status === 'error' ? 'ERRORE' : m.status.toUpperCase();
          rendered.push({
            idx: i,
            kind: 'tool',
            text: `[TOOL ${tag}] ${m.title}${outPreview ? ` -> ${outPreview}` : ''}`,
            important: m.status === 'error' || m.tool === 'edit_file' || m.tool === 'write_file',
          });
        }
      }
    }

    let picked: RenderedTurn[];
    if (qTerms.length > 0) {
      const matchIndices = new Set<number>();
      for (let i = 0; i < rendered.length; i++) {
        if (scoreText(qTerms, rendered[i].text) > 0) {
          for (let d = -1; d <= 1; d++) {
            const j = i + d;
            if (j >= 0 && j < rendered.length) matchIndices.add(j);
          }
          // Also include the concluding assistant reply of that turn so the resolution is never missed
          for (let j = i + 1; j < rendered.length; j++) {
            if (rendered[j].kind === 'user') break;
            if (rendered[j].kind === 'assistant') {
              matchIndices.add(j);
              break;
            }
          }
        }
      }
      picked = [...matchIndices]
        .sort((a, b) => a - b)
        .map((i) => rendered[i])
        .slice(-maxMsgs);
      if (picked.length === 0) {
        return `Nessuna corrispondenza per "${opts.query}" nella chat ${chat.id} («${chat.title}»).`;
      }
    } else if (rendered.length <= maxMsgs) {
      picked = rendered;
    } else {
      // Keep the opening user request + most recent turns + any earlier error/edit highlights
      const first = rendered.slice(0, 2);
      const tail = rendered.slice(-(maxMsgs - 2));
      picked = [...first, { idx: -1, kind: 'tool', text: `... (${rendered.length - maxMsgs} eventi intermedi omessi; passa \`query\` per filtrare) ...`, important: false }, ...tail];
    }

    const summary = summarizeChatFile(chat);
    const header: string[] = [
      `Chat: «${chat.title}» [chat_id=${chat.id}]`,
      `Progetto: ${path.basename(chat.projectRoot)} (${chat.projectRoot}) · Aggiornata: ${new Date(chat.updatedAt).toISOString().slice(0, 10)}`,
    ];
    if (summary.filesModified?.length) header.push(`File modificati: ${summary.filesModified.join(', ')}`);
    if (summary.failedAttempts?.length) header.push(`Errori/tentativi falliti: ${summary.failedAttempts.join(' | ')}`);
    if (summary.verifiedCommands?.length) header.push(`Comandi riusciti: ${summary.verifiedCommands.join(' | ')}`);
    if (summary.completedTodos?.length) header.push(`Checklist completata: ${summary.completedTodos.join('; ')}`);

    let body = [...header, '', ...picked.map((r) => r.text)].join('\n');
    if (body.length > MAX_READ_CHAT_CHARS) {
      body = `${body.slice(0, MAX_READ_CHAT_CHARS - 20)}\n…[troncato]`;
    }
    return body;
  }

  /** Tool output for `memory_search`. */
  toolSearch(query: string, activeProjectRoot: string | null): string {
    const hits = this.search(query, activeProjectRoot, 12);
    if (hits.length === 0) return 'Nessun risultato trovato nella memoria persistente.';
    return hits
      .map((h, i) => {
        const day = new Date(h.updatedAt).toISOString().slice(0, 10);
        const chatTag = h.kind === 'chat' && h.chatId ? ` [chat_id=${h.chatId}]` : '';
        const fact = h.kind === 'fact' ? this.data.facts.find((f) => f.id === h.id) : undefined;
        const label = fact && sourceOf(fact) === 'model' ? `${MODEL_FACT_LABEL} ` : '';
        return `${i + 1}. [${h.kind}] ${h.title}${chatTag} (${day})\n   ${label}${h.text}`;
      })
      .join('\n');
  }

  /** Tool output for `memory_list_chats`. */
  toolListChats(projectFilter?: string, query?: string): string {
    let list = [...this.data.chats];
    if (projectFilter?.trim()) {
      const f = projectFilter.trim().toLowerCase();
      list = list.filter((c) => c.projectName.toLowerCase().includes(f) || c.projectRoot.toLowerCase().includes(f));
    }
    if (query?.trim()) {
      const terms = tokenize(query);
      list = list.filter(
        (c) => scoreText(terms, `${c.title} ${c.summary} ${c.filesTouched.join(' ')} ${(c.failedAttempts ?? []).join(' ')}`) > 0,
      );
    }
    if (list.length === 0) return 'Nessuna chat trovata in memoria.';
    return list
      .slice(0, 15)
      .map((c, i) => {
        const day = new Date(c.updatedAt).toISOString().slice(0, 10);
        const mod = c.filesModified?.length ? c.filesModified : c.filesTouched;
        const files = mod.length ? ` | file: ${mod.slice(0, 5).join(', ')}` : '';
        const fails = c.failedAttempts?.length ? `\n   Falliti: ${c.failedAttempts.slice(0, 2).join(' ; ')}` : '';
        return `${i + 1}. [${c.projectName}] ${day} [chat_id=${c.chatId}] — ${c.title} (${c.messageCount} msg)${files}\n   ${c.summary}${fails}`;
      })
      .join('\n');
  }

  // ------------------------------------------------------------ trust labels & staleness
  private factPrefix(f: MemoryFact): string {
    return sourceOf(f) === 'model' ? `${MODEL_FACT_LABEL} ` : '';
  }

  /**
   * Marks project facts as superseded when ALL their files are gone while the project root still exists
   * (a missing/unmounted root proves nothing). Sync fs.existsSync, only the active project, throttled unless `force` (once per turn).
   */
  private refreshStaleness(activeProjectRoot: string | null, force: boolean): void {
    if (!activeProjectRoot) return;
    const key = normalizeProjectKey(activeProjectRoot);
    const now = Date.now();
    if (!force && now - (this.lastStaleCheck.get(key) ?? 0) < STALE_CHECK_MS) return;
    this.lastStaleCheck.set(key, now);
    if (!fs.existsSync(activeProjectRoot)) return;
    let changed = false;
    for (const f of this.data.facts) {
      if (f.superseded || f.scope !== 'project' || !f.files?.length || !f.projectRoot || !sameProject(f.projectRoot, activeProjectRoot)) continue;
      if (f.files.every((rel) => !fs.existsSync(path.resolve(activeProjectRoot, rel)))) {
        f.superseded = { reason: 'missing-files', at: now };
        changed = true;
      }
    }
    if (changed) void this.persist().catch(() => undefined);
  }

  // ------------------------------------------------------------ Vault notes support (see MemoryVaultSync)
  setVaultMirrorPath(rel: string | null): void {
    this.lastMirrorPath = rel;
  }

  getVaultNoteRecords(): Record<string, VaultNoteRecord> {
    return Object.fromEntries(Object.entries(this.data.vaultNotes ?? {}).map(([k, r]) => [k, { hash: r.hash, ids: [...r.ids] }]));
  }

  /** Records what was last written to the managed notes (no listener notification: it must not retrigger the sync). */
  async setVaultNoteRecords(patch: Record<string, VaultNoteRecord>): Promise<void> {
    const cur = this.data.vaultNotes ?? {};
    const same = (a: VaultNoteRecord | undefined, b: VaultNoteRecord) => !!a && a.hash === b.hash && a.ids.length === b.ids.length && a.ids.every((x, i) => x === b.ids[i]);
    if (Object.entries(patch).every(([k, r]) => same(cur[k], r))) return;
    this.data.vaultNotes = { ...cur, ...patch };
    await this.persist(true);
  }

  /** Applies edits read back from an Obsidian note in one persist (deletes, then updates, then adds). Returns true when something changed. */
  async applyVaultEdits(
    target: { scope: 'global' } | { scope: 'project'; projectRoot: string },
    plan: { deletes: readonly string[]; updates: ReadonlyArray<{ id: string; text?: string; category?: MemoryCategory; source?: MemorySource }>; adds: ReadonlyArray<{ text: string; category: MemoryCategory; source: MemorySource }> },
  ): Promise<boolean> {
    let changed = false;
    if (plan.deletes.length) {
      const del = new Set(plan.deletes);
      const before = this.data.facts.length;
      this.data.facts = this.data.facts.filter((f) => !del.has(f.id));
      changed = this.data.facts.length !== before;
    }
    const now = Date.now();
    for (const u of plan.updates) {
      const f = this.data.facts.find((x) => x.id === u.id);
      if (!f) continue;
      if (u.text !== undefined) f.text = squash(u.text, MAX_FACT_CHARS);
      if (u.category) f.category = u.category;
      if (u.source) f.source = u.source;
      f.updatedAt = now;
      changed = true;
    }
    for (const a of plan.adds) {
      try {
        this.upsertFact({
          category: a.category,
          text: a.text,
          scope: target.scope,
          projectRoot: target.scope === 'project' ? target.projectRoot : null,
          source: a.source,
        });
        changed = true;
      } catch {
        /* empty text after cleanup: ignore the line */
      }
    }
    if (changed) await this.persist();
    return changed;
  }

  /**
   * Remembers the test/build commands that passed in a verified goal or fix (other commands are ignored), shown in the
   * project hub as "Come si verifica": `cd <dir>;` and output filters dropped, one entry per command form, newest first.
   * Returns true when the list changed.
   */
  async recordVerifiedCommands(projectRoot: string | null, commands: readonly string[], at = Date.now()): Promise<boolean> {
    if (!projectRoot) return false;
    const proj = this.data.projects.find((x) => sameProject(x.root, projectRoot));
    if (!proj) return false;
    const fresh = [...commands].reverse().filter(isVerificationCommand).map((c) => commandCore(c));
    if (fresh.length === 0) return false;
    const seen = new Set<string>();
    const next: Array<{ command: string; at: number }> = [];
    for (const c of [...fresh.map((command) => ({ command, at })), ...(proj.verifiedCommands ?? [])]) {
      const form = normalizeCommandForm(c.command);
      if (seen.has(form)) continue;
      seen.add(form);
      next.push(c);
    }
    const kept = next.slice(0, MAX_VERIFIED_COMMANDS);
    if (JSON.stringify(kept) === JSON.stringify(proj.verifiedCommands ?? [])) return false;
    proj.verifiedCommands = kept;
    await this.persist();
    return true;
  }

  /** Counts a use of Vault notes (never `_cuckCoDe/`) for the project; written by the next debounced Vault sync, not immediately. */
  recordVaultNoteUse(projectRoot: string | null, paths: readonly string[]): void {
    if (!projectRoot) return;
    const proj = this.data.projects.find((x) => sameProject(x.root, projectRoot));
    if (!proj) return;
    const rels = [...new Set(paths.map((r) => r.replace(/\\/g, '/')).filter((r) => r.length > 0 && r.length <= 1024 && !r.startsWith('_cuckCoDe/') && /\.(md|canvas)$/i.test(r)))];
    if (rels.length === 0) return;
    const counts: Record<string, number> = { ...(proj.vaultNotes ?? {}) };
    for (const r of rels) counts[r] = (counts[r] ?? 0) + 1;
    proj.vaultNotes = Object.fromEntries(
      Object.entries(counts)
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, MAX_VAULT_NOTES),
    );
    this.vaultNotesDirty = true;
    this.opts.onVaultNotesUsed?.();
  }

  /** Persists pending bookkeeping (Vault note usage counts) without notifying listeners. */
  async flushDirty(): Promise<void> {
    if (this.vaultNotesDirty) await this.persist(true);
  }

  /** File base name of the project hub note (`_cuckCoDe/Projects/<name>.md`), with the collision suffix when needed. */
  projectHubName(projectRoot: string | null): string | null {
    if (!projectRoot) return null;
    const known = this.data.projects.map((p) => ({ root: p.root, name: p.name }));
    if (!known.some((p) => sameProject(p.root, projectRoot))) known.push({ root: projectRoot, name: path.basename(projectRoot) || projectRoot });
    const names = assignHubNames(known);
    const match = known.find((p) => sameProject(p.root, projectRoot));
    return match ? (names.get(match.root) ?? null) : null;
  }

  // ------------------------------------------------------------ internals
  private upsertChat(entry: MemoryChatEntry): void {
    const idx = this.data.chats.findIndex((c) => c.chatId === entry.chatId && sameProject(c.projectRoot, entry.projectRoot));
    if (idx >= 0) this.data.chats[idx] = entry;
    else this.data.chats.unshift(entry);
    this.data.chats.sort((a, b) => b.updatedAt - a.updatedAt);
    if (this.data.chats.length > MAX_CHATS) this.data.chats.length = MAX_CHATS;
  }

  private recountProjectChats(projectRoot: string): void {
    const p = this.data.projects.find((x) => sameProject(x.root, projectRoot));
    if (p) p.chatCount = this.data.chats.filter((c) => sameProject(c.projectRoot, projectRoot)).length;
  }

  private async upsertProject(root: string, touchedFiles: readonly string[], activeAt: number): Promise<void> {
    const stack = await detectStackTerms(root).catch(() => []);
    const chatCount = this.data.chats.filter((c) => sameProject(c.projectRoot, root)).length;
    const latestTitles = this.data.chats
      .filter((c) => sameProject(c.projectRoot, root))
      .slice(0, 3)
      .map((c) => c.title);
    const existing = this.data.projects.find((p) => sameProject(p.root, root));
    if (existing) {
      existing.stack = [...new Set([...existing.stack, ...stack])].slice(0, 12);
      existing.keyFiles = [...new Set([...touchedFiles, ...existing.keyFiles])].slice(0, 16);
      existing.chatCount = chatCount;
      existing.lastActiveAt = Math.max(existing.lastActiveAt, activeAt);
      if (latestTitles.length) existing.summary = squash(`Attività recenti: ${latestTitles.join('; ')}`, 240);
    } else {
      this.data.projects.unshift({
        root,
        name: path.basename(root) || root,
        stack: stack.slice(0, 12),
        summary: latestTitles.length ? squash(`Attività recenti: ${latestTitles.join('; ')}`, 240) : '',
        keyFiles: [...new Set(touchedFiles)].slice(0, 16),
        chatCount,
        lastActiveAt: activeAt,
      });
      if (this.data.projects.length > MAX_PROJECTS) this.data.projects.length = MAX_PROJECTS;
    }
  }

  /** `silent` persists without notifying listeners (bookkeeping that must not retrigger the Vault sync). */
  private persist(silent = false): Promise<void> {
    this.vaultNotesDirty = false;
    this.data.updatedAt = Date.now();
    const snapshot = JSON.stringify(this.data, null, 2);
    const run = this.writeQueue.then(async () => {
      await this.writeAtomic(this.opts.filePath, snapshot);
      if (!silent) this.opts.onChanged?.();
    });
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async writeAtomic(target: string, content: string): Promise<void> {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, content, 'utf8');
      await fsp.rename(tmp, target);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  flush(): Promise<void> {
    return this.writeQueue.then(() => undefined);
  }
}
