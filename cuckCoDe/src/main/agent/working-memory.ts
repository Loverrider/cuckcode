// Pure session working memory & deterministic user-rule extraction (0 GPU).
// Tracks what happened across messages in long debugging sessions (EFI, firmware, multi-hour builds)
// so trimming/compaction never wipes failed attempts, edited files, build commands or user constraints.
import type { MemoryCategory, MemoryScope, ToolMessage, UiMessage, UserMessage } from '../../shared/types';
import { errorSignature } from '../vault/error-memory';

export interface FailedAttempt {
  key: string;
  command: string;
  error: string;
  count: number;
  ts: number;
}

export interface SessionFactNote {
  category: MemoryCategory;
  text: string;
}

export interface ExtractedRule {
  category: MemoryCategory;
  scope: MemoryScope;
  text: string;
}

const MAX_FAILED = 8;
const MAX_VERIFIED = 4;
const MAX_SESSION_FACTS = 8;
const MAX_CONSTRAINTS = 6;
const GOAL_TEXT_MAX = 450;
const GOAL_OPEN_ITEMS_MAX = 10;
const GOAL_ITEM_MAX = 90;

/** Active /goal contract anchored in working memory so the requirements survive every context compaction. */
export interface GoalContract {
  goal: string;
  openItems: string[];
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function normCmd(cmd: string): string {
  return cmd.replace(/\s+/g, ' ').trim();
}

function stripInternalHints(output: string): string {
  return String(output ?? '')
    .replace(/\[(?:output del tool[^\]]*|Memoria errori[^\]]*|NON SEMPLIFICARE[^\]]*|PASSA ALLE MODIFICHE REALI|CAMBIA STRATEGIA[^\]]*|DIAGNOSI TIMEOUT[^\]]*)\][^\n]*(?:\n(?![^\n]*(?:error|exception|failed|fatal|LNK\d+|TS\d+|EFI_|ExitCode))[^\n]*)*/gi, '')
    .trim();
}

function firstErrorLine(output: string): string {
  const cleaned = stripInternalHints(output);
  const sig = errorSignature(cleaned) ?? errorSignature(output);
  if (sig?.text) return clip(sig.text, 140);
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return clip(lines[0] ?? 'comando fallito', 140);
}

/**
 * Deterministic 0-GPU extractor of explicit durable preferences, conventions, constraints or prior-failure
 * warnings written by the user in normal chat messages (e.g. "ricorda che...", "non usare mai...",
 * "usa sempre...", "il comando di build è..."). Conservative by design to avoid noisy false positives.
 */
export function extractExplicitUserRules(userText: string): ExtractedRule[] {
  const raw = String(userText ?? '').trim();
  if (!raw || raw.startsWith('/') || raw.length < 14 || raw.length > 2500) return [];
  const out: ExtractedRule[] = [];
  const seen = new Set<string>();

  const push = (category: MemoryCategory, scope: MemoryScope, text: string) => {
    const clean = clip(text.replace(/^[\s:,-]+/, '').replace(/[.?!]+$/, ''), 240);
    if (clean.length < 12) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ category, scope, text: clean });
  };

  // Split into sentence-like segments without breaking paths/versions (e.g. "v1.2" or "main.c")
  const segments = raw
    .split(/(?:\r?\n)+|(?<=[.!?])\s+(?=[A-ZÀÈÉÌÒÙ0-9])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && s.length <= 360);

  for (const seg of segments) {
    // Ignore pure questions
    if (seg.endsWith('?') && !/\b(?:ricorda|memorizza|segna|tieni a mente|remember)\b/i.test(seg)) continue;

    // 1. Explicit "remember / tieni a mente / per sempre"
    const mRem = /^(?:(?:per favore|pls|nota|importante)[:,\s]+)?(?:ricorda(?:ti)?|memorizza|tieni a mente|segna(?:ti)?|remember)(?:\s+(?:che|sempre|per sempre|bene))?[:,\s]+(.+)$/i.exec(seg);
    if (mRem?.[1]) {
      const globalHint = /\b(?:tutti i progetti|ovunque|in generale|sempre in italiano|globalmente|sempre conciso)\b/i.test(mRem[1]);
      push(globalHint ? 'preference' : 'convention', globalHint ? 'global' : 'project', mRem[1]);
      continue;
    }

    // 2. Strong prohibitions / mandatory conventions ("non usare mai...", "usa sempre...", "d'ora in poi...")
    if (
      /\b(?:non\s+(?:usare|toccare|modificare|cambiare|lanciare|eseguire)\s+mai|mai\s+(?:usare|toccare|modificare)|usa\s+sempre|d['’]ora\s+in\s+poi|da\s+adesso\s+in\s+poi|never\s+use|always\s+use|do\s+not\s+ever)\b/i.test(seg)
    ) {
      const globalHint = /\b(?:in generale|su tutti i progetti|rispondi sempre|scrivi sempre)\b/i.test(seg);
      push(globalHint ? 'preference' : 'convention', globalHint ? 'global' : 'project', seg);
      continue;
    }

    // 3. Explicit toolchain / build / environment facts ("il comando di build è...", "il compilatore è...", "stiamo compilando per...")
    if (
      /(?:^|\s)(?:il\s+comando\s+(?:di\s+)?(?:build|compilazione|test|avvio)\s+[èe](?=\s|$)|la\s+toolchain\s+[èe](?=\s|$)|il\s+target\s+[èe](?=\s|$)|compiliamo\s+con(?=\s|$)|build\s+command\s+is(?=\s|$)|target\s+arch(?:itecture)?\s+is(?=\s|$))/i.test(
        seg,
      )
    ) {
      push('architecture', 'project', seg);
      continue;
    }

    // 4. Explicit prior dead-ends reported by the user ("abbiamo già provato X ma non funziona...")
    if (/\b(?:abbiamo\s+gi[àa]\s+provato|ho\s+gi[àa]\s+provato|gi[àa]\s+testato.*(?:non\s+funziona|fallisce|crasha|si\s+blocca)|already\s+tried.*(?:fail|crash|doesn't\s+work))\b/i.test(seg)) {
      push('fix', 'project', seg);
    }
  }

  return out.slice(0, 3);
}

/**
 * Compact operational memory for the active chat. Survives tool trimming and compaction,
 * and can be rebuilt deterministically from persisted `UiMessage[]` when reopening a chat.
 */
export class SessionWorkingMemory {
  private failed = new Map<string, FailedAttempt>();
  private verified: string[] = [];
  private lastCheck: { status: 'pass' | 'fail'; command: string; detail: string } | null = null;
  private learned: SessionFactNote[] = [];
  private constraints: string[] = [];
  private editedFiles = new Map<string, { added: number; deleted: number }>();
  private goalContract: GoalContract | null = null;

  reset(): void {
    this.failed.clear();
    this.verified = [];
    this.lastCheck = null;
    this.learned = [];
    this.constraints = [];
    this.editedFiles.clear();
    this.goalContract = null;
  }

  /**
   * Anchors the active /goal (clipped) and its still-open checklist items (status !== 'done'), rendered at the top of
   * the working-memory block and of the compaction notes. Call again after every checklist update.
   */
  setGoalContract(goal: string, todos: ReadonlyArray<{ title: string; status: string }> = []): void {
    const text = clip(String(goal ?? ''), GOAL_TEXT_MAX);
    if (!text) {
      this.goalContract = null;
      return;
    }
    const openItems = todos
      .filter((t) => t.status !== 'done')
      .map((t) => clip(String(t.title ?? ''), GOAL_ITEM_MAX))
      .filter(Boolean)
      .slice(0, GOAL_OPEN_ITEMS_MAX);
    this.goalContract = { goal: text, openItems };
  }

  clearGoalContract(): void {
    this.goalContract = null;
  }

  getGoalContract(): GoalContract | null {
    return this.goalContract ? { goal: this.goalContract.goal, openItems: [...this.goalContract.openItems] } : null;
  }

  recordEdit(filePath: string, added = 0, deleted = 0): void {
    const clean = filePath.replace(/\\/g, '/').trim();
    if (!clean) return;
    const prev = this.editedFiles.get(clean) ?? { added: 0, deleted: 0 };
    this.editedFiles.set(clean, { added: prev.added + added, deleted: prev.deleted + deleted });
  }

  hasEditedFiles(): boolean {
    return this.editedFiles.size > 0;
  }

  recordCommandFailure(command: string, output: string): void {
    const cmd = clip(normCmd(command), 120);
    const err = firstErrorLine(output);
    const sig = errorSignature(output);
    const key = sig ? `${sig.key}` : `${cmd.toLowerCase()}::${err.toLowerCase().slice(0, 60)}`;
    const prev = this.failed.get(key);
    this.failed.set(key, {
      key,
      command: cmd,
      error: err,
      count: (prev?.count ?? 0) + 1,
      ts: Date.now(),
    });
    if (this.failed.size > MAX_FAILED) {
      const oldest = [...this.failed.values()].sort((a, b) => a.ts - b.ts)[0];
      if (oldest) this.failed.delete(oldest.key);
    }
    this.lastCheck = { status: 'fail', command: cmd, detail: err };
  }

  recordCommandSuccess(command: string): void {
    const cmd = clip(normCmd(command), 120);
    if (!cmd) return;
    // Remove matching failed attempts for the exact same normalized command (now resolved)
    for (const [k, v] of this.failed.entries()) {
      if (v.command.toLowerCase() === cmd.toLowerCase()) this.failed.delete(k);
    }
    this.verified = [cmd, ...this.verified.filter((c) => c.toLowerCase() !== cmd.toLowerCase())].slice(0, MAX_VERIFIED);
    this.lastCheck = { status: 'pass', command: cmd, detail: 'ExitCode 0' };
  }

  recordLearnedFact(category: MemoryCategory, text: string): void {
    const clean = clip(text, 180);
    if (!clean) return;
    const norm = clean.toLowerCase();
    this.learned = [{ category, text: clean }, ...this.learned.filter((f) => f.text.toLowerCase() !== norm)].slice(0, MAX_SESSION_FACTS);
  }

  recordConstraint(text: string): void {
    const clean = clip(text, 180);
    if (!clean) return;
    const norm = clean.toLowerCase();
    this.constraints = [clean, ...this.constraints.filter((c) => c.toLowerCase() !== norm)].slice(0, MAX_CONSTRAINTS);
  }

  /** Rebuilds working memory deterministically when resuming a saved chat from disk. */
  hydrateFromUi(ui: readonly UiMessage[]): void {
    const contract = this.goalContract; // the active /goal contract is runner state, not derived from the UI
    this.reset();
    this.goalContract = contract;
    for (const m of ui) {
      if (m.kind === 'user') {
        for (const r of extractExplicitUserRules((m as UserMessage).text)) {
          this.recordConstraint(r.text);
        }
        continue;
      }
      if (m.kind !== 'tool') continue;
      const t = m as ToolMessage;
      if ((t.tool === 'edit_file' || t.tool === 'write_file') && t.status === 'done' && t.filePath) {
        this.recordEdit(t.filePath, t.diff?.added ?? 0, t.diff?.deleted ?? 0);
      } else if (t.tool === 'run_command') {
        const cmd = typeof t.args?.command === 'string' ? t.args.command : t.title.replace(/^run_command\s+/i, '');
        if (t.status === 'error') this.recordCommandFailure(cmd, t.output || '');
        else if (t.status === 'done') this.recordCommandSuccess(cmd);
      } else if (t.tool === 'memory_save' && t.status === 'done') {
        const txt = typeof t.args?.text === 'string' ? t.args.text : '';
        const cat = typeof t.args?.category === 'string' ? (t.args.category as MemoryCategory) : 'fact';
        if (txt) this.recordLearnedFact(cat, txt);
      }
    }
  }

  /** Compact block injected transiently on the latest user turn (~100–250 tokens). Empty when nothing tracked yet. */
  renderPromptBlock(): string {
    const lines: string[] = [];
    if (this.goalContract) {
      lines.push(`Obiettivo /goal attivo (NON ridurre lo scope, nessun mockup): ${this.goalContract.goal}`);
      if (this.goalContract.openItems.length > 0) lines.push(`Requisiti ancora aperti: ${this.goalContract.openItems.join(' · ')}`);
    }
    if (this.editedFiles.size > 0) {
      const files = [...this.editedFiles.entries()]
        .slice(-10)
        .map(([f, s]) => (s.added || s.deleted ? `${f} (+${s.added}/-${s.deleted})` : f));
      lines.push(`File modificati in questa chat: ${files.join(', ')}`);
    }
    if (this.lastCheck) {
      lines.push(
        this.lastCheck.status === 'pass'
          ? `Ultima verifica: PASS — \`${this.lastCheck.command}\``
          : `Ultima verifica: FAIL — \`${this.lastCheck.command}\` → ${this.lastCheck.detail}`,
      );
    }
    if (this.failed.size > 0) {
      lines.push('Tentativi/errori già falliti in questa chat (NON ripeterli senza cambiare approccio):');
      const sorted = [...this.failed.values()].sort((a, b) => b.ts - a.ts).slice(0, 6);
      for (const f of sorted) {
        const rep = f.count > 1 ? ` (${f.count}x)` : '';
        lines.push(`- \`${f.command}\`${rep}: ${f.error}`);
      }
    }
    if (this.verified.length > 0) {
      lines.push(`Comandi riusciti finora: ${this.verified.map((c) => `\`${c}\``).join(' · ')}`);
    }
    if (this.constraints.length > 0) {
      lines.push('Vincoli utente in questa chat:');
      for (const c of this.constraints) lines.push(`- ${c}`);
    }
    if (this.learned.length > 0) {
      lines.push('Ricordi salvati in questa sessione:');
      for (const f of this.learned) lines.push(`- [${f.category}] ${f.text}`);
    }
    if (lines.length === 0) return '';
    return ['<session_working_memory>', ...lines, '</session_working_memory>'].join('\n');
  }

  /** Compact notes appended to compaction summaries so long multi-compaction debug loops never lose state. */
  renderCompactionNotes(): string {
    const parts: string[] = [];
    if (this.goalContract) {
      parts.push(`Obiettivo /goal attivo (NON ridurre lo scope, nessun mockup): ${this.goalContract.goal}`);
      if (this.goalContract.openItems.length > 0) parts.push(`Requisiti ancora aperti: ${this.goalContract.openItems.join(' | ')}`);
    }
    if (this.editedFiles.size > 0) {
      parts.push(`File modificati: ${[...this.editedFiles.keys()].slice(-12).join(', ')}`);
    }
    if (this.failed.size > 0) {
      const list = [...this.failed.values()]
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 5)
        .map((f) => `${f.command} -> ${f.error}`);
      parts.push(`Errori/tentativi già falliti: ${list.join(' | ')}`);
    }
    if (this.verified.length > 0) {
      parts.push(`Comandi verificati OK: ${this.verified.join(' | ')}`);
    }
    if (this.constraints.length > 0) {
      parts.push(`Vincoli utente: ${this.constraints.join(' | ')}`);
    }
    return parts.join('\n');
  }
}
