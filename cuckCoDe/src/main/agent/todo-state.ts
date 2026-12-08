// Pure checklist state manager & "continua" resume directive builder (0 GPU, fully testable).
// Solves two real failure modes in long local-LLM sessions:
// 1. Checklists getting stuck at 0/N (status aliases, accidental wipes on partial updates, forgetting to tick done steps).
// 2. Short "continua" / "vai avanti" messages after a stop/compaction causing the agent to lose track or re-do work.
import type { TodoItem, TodoStatus } from '../../shared/types';

export interface TodoStats {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  pct: number;
  current: TodoItem | null;
}

export interface MergeTodoOptions {
  /** 'replace' replaces the whole list (default when >= 3 items or no existing list); 'merge' updates matching items by id/title. */
  mode?: 'replace' | 'merge';
  /** Must be true to intentionally clear an existing non-empty checklist with an empty array. */
  clear?: boolean;
}

export interface MergeTodoResult {
  todos: TodoItem[];
  changed: boolean;
  preservedFromEmpty: boolean;
  appliedMode: 'replace' | 'merge';
}

const DONE_VALUES = new Set([
  'done',
  'completed',
  'complete',
  'finished',
  'fatto',
  'fatta',
  'completato',
  'completata',
  'eseguito',
  'eseguita',
  'verificato',
  'verificata',
  'ok',
  'x',
  '[x]',
  '✓',
  '✔',
  '✅',
]);

const IN_PROGRESS_VALUES = new Set([
  'in_progress',
  'inprogress',
  'in_corso',
  'incorso',
  'working',
  'active',
  'running',
  'wip',
  'doing',
  'current',
  'attivo',
  'attiva',
  '~',
  '[~]',
  '◐',
  '⏳',
]);

/** Robust status normalizer accepting English, Italian, checkbox symbols and boolean done/completed fields. */
export function normalizeTodoStatus(value: unknown, rawObj?: Record<string, unknown>): TodoStatus {
  if (rawObj) {
    if (rawObj.done === true || rawObj.completed === true || rawObj.checked === true) return 'done';
    if (rawObj.in_progress === true || rawObj.inProgress === true || rawObj.active === true) return 'in_progress';
  }
  const raw = String(value ?? '').trim().toLowerCase();
  const norm = raw.replace(/[\s-]+/g, '_');
  if (DONE_VALUES.has(raw) || DONE_VALUES.has(norm)) return 'done';
  if (IN_PROGRESS_VALUES.has(raw) || IN_PROGRESS_VALUES.has(norm)) return 'in_progress';
  return 'pending';
}

/** Normalizes a todo title for fuzzy matching (ignores case, checkbox prefixes, numbering and extra spaces). */
export function normalizeTodoTitle(title: string): string {
  return String(title ?? '')
    .toLowerCase()
    .replace(/^\s*(?:[-*]\s*)?(?:\[[ xX~✓]\]\s*)?/, '')
    .replace(/^(?:task|step|passo|fase)?\s*\d+\s*[:.)-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTodoTitle(raw: unknown, fallbackIndex: number): string {
  const s = String(raw ?? '')
    .replace(/^\s*(?:[-*]\s*)?\[[ xX~✓]\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, 200) || `Passo ${fallbackIndex + 1}`;
}

interface ParsedIncoming {
  id?: string;
  title: string;
  status: TodoStatus;
}

function parseIncomingItems(items: unknown): ParsedIncoming[] {
  if (!Array.isArray(items)) throw new Error('Argomento items deve essere un array.');
  const out: ParsedIncoming[] = [];
  for (let i = 0; i < Math.min(50, items.length); i++) {
    const raw = items[i];
    const obj = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { title: String(raw ?? '') }) as Record<string, unknown>;
    const rawTitle = obj.title ?? obj.text ?? obj.name ?? obj.step ?? '';
    const title = cleanTodoTitle(rawTitle, i);
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : undefined;
    // Detect inline checkbox status when status field is omitted: e.g. "[x] Fix pattern"
    let statusInput = obj.status ?? obj.state;
    if (statusInput === undefined && typeof rawTitle === 'string') {
      const m = /^\s*(?:[-*]\s*)?\[([ xX~✓])\]/.exec(rawTitle);
      if (m) statusInput = `[${m[1]}]`;
    }
    const status = normalizeTodoStatus(statusInput, obj);
    out.push({ id, title, status });
  }
  return out;
}

function findMatchingIndex(list: readonly TodoItem[], item: ParsedIncoming): number {
  if (item.id) {
    const byId = list.findIndex((t) => t.id === item.id);
    if (byId >= 0) return byId;
  }
  const exact = item.title.toLowerCase();
  const byExact = list.findIndex((t) => t.title.toLowerCase() === exact);
  if (byExact >= 0) return byExact;
  const norm = normalizeTodoTitle(item.title);
  if (norm.length >= 4) {
    const byNorm = list.findIndex((t) => normalizeTodoTitle(t.title) === norm);
    if (byNorm >= 0) return byNorm;
  }
  return -1;
}

/** Keeps at most one `in_progress` item at a time so UI and resume focus remain unambiguous. */
function enforceSingleInProgress(items: TodoItem[]): TodoItem[] {
  let seenInProgress = false;
  return items.map((t) => {
    if (t.status !== 'in_progress') return t;
    if (!seenInProgress) {
      seenInProgress = true;
      return t;
    }
    return { ...t, status: 'pending' as const };
  });
}

function sameTodoList(a: readonly TodoItem[], b: readonly TodoItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].title !== b[i].title || a[i].status !== b[i].status) return false;
  }
  return true;
}

/**
 * Merges or replaces the checklist safely:
 * - Auto-switches to 'merge' when the caller passes a partial update (1–2 matching items on a larger checklist)
 *   so local models never accidentally wipe the other tasks.
 * - Refuses accidental empty wipes unless `clear: true`.
 * - Preserves stable IDs across updates and deduplicates identical titles.
 */
export function applyTodoUpdate(
  existing: readonly TodoItem[],
  rawItems: unknown,
  opts: MergeTodoOptions = {},
): MergeTodoResult {
  const incoming = parseIncomingItems(rawItems);

  if (incoming.length === 0) {
    if (opts.clear === true || existing.length === 0) {
      return { todos: [], changed: existing.length > 0, preservedFromEmpty: false, appliedMode: 'replace' };
    }
    return { todos: [...existing], changed: false, preservedFromEmpty: true, appliedMode: 'merge' };
  }

  // Heuristic: if an existing list has >= 3 items and the model only sent 1–2 items that match existing ones,
  // treat it as a partial status update ('merge') unless the caller explicitly asked for 'replace'.
  let mode: 'replace' | 'merge' = opts.mode ?? 'replace';
  if (!opts.mode && existing.length >= 3 && incoming.length < existing.length && incoming.length <= 2) {
    const allMatchExisting = incoming.every((it) => findMatchingIndex(existing, it) >= 0);
    if (allMatchExisting) mode = 'merge';
  }

  let next: TodoItem[];
  if (mode === 'merge' && existing.length > 0) {
    next = existing.map((t) => ({ ...t }));
    let seq = next.length;
    for (const it of incoming) {
      const idx = findMatchingIndex(next, it);
      if (idx >= 0) {
        next[idx] = {
          ...next[idx],
          title: it.title && it.title !== `Passo ${idx + 1}` ? it.title : next[idx].title,
          status: it.status,
        };
      } else if (next.length < 50) {
        seq++;
        next.push({ id: it.id ?? `todo-${seq}`, title: it.title, status: it.status });
      }
    }
  } else {
    const usedIds = new Set<string>();
    const seenTitles = new Set<string>();
    next = [];
    for (let i = 0; i < incoming.length; i++) {
      const it = incoming[i];
      const titleKey = it.title.toLowerCase();
      if (seenTitles.has(titleKey)) continue;
      seenTitles.add(titleKey);
      const prevIdx = findMatchingIndex(existing, it);
      const preferredId = it.id ?? (prevIdx >= 0 ? existing[prevIdx].id : `todo-${next.length + 1}`);
      let id = preferredId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${preferredId}-${suffix++}`;
      }
      usedIds.add(id);
      next.push({ id, title: it.title, status: it.status });
    }
  }

  next = enforceSingleInProgress(next);
  return {
    todos: next,
    changed: !sameTodoList(existing, next),
    preservedFromEmpty: false,
    appliedMode: mode,
  };
}

export function todoStats(todos: readonly TodoItem[]): TodoStats {
  const total = todos.length;
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  for (const t of todos) {
    if (t.status === 'done') done++;
    else if (t.status === 'in_progress') inProgress++;
    else pending++;
  }
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending') ?? null;
  return { total, done, inProgress, pending, pct: total ? Math.round((done / total) * 100) : 0, current };
}

export function formatTodoUpdateMessage(res: MergeTodoResult): string {
  if (res.preservedFromEmpty) {
    return `Checklist preservata (${res.todos.length} voci): per svuotarla esplicitamente passa clear: true.`;
  }
  const st = todoStats(res.todos);
  if (st.total === 0) return 'Checklist svuotata (0 voci).';
  if (st.done === st.total) return `Checklist aggiornata: ${st.done}/${st.total} completate (100%). Tutti i passi sono conclusi.`;
  const nextPart = st.current ? ` Passo attuale: «${st.current.title}» (${st.current.status}).` : '';
  return `Checklist aggiornata: ${st.done}/${st.total} completate (${st.pct}%).${nextPart}`;
}

export function buildStaleTodoNudge(todos: readonly TodoItem[], editsOrChecks: number): string {
  const st = todoStats(todos);
  if (st.total === 0 || st.done === st.total) return '';
  const current = st.current ? ` Passo segnato attuale: «${st.current.title}».` : '';
  return (
    `[PROMEMORIA CHECKLIST — ${st.done}/${st.total} completate dopo ${editsOrChecks} modifiche/verifiche]\n` +
    `Aggiorna \`update_todo\` marcando \`done\` i passi già completati e \`in_progress\` quello su cui stai lavorando ora.${current}`
  );
}

export function buildCreateTodoNudge(editsOrChecks: number): string {
  return (
    `[SUGGERIMENTO CHECKLIST]\n` +
    `Stai gestendo un task multi-step (${editsOrChecks} modifiche/comandi): crea una breve checklist con \`update_todo\` (3–6 passi concreti) e aggiornala man mano così non perdi il filo se il task viene interrotto o ripreso con "continua".`
  );
}

export function buildTodoSyncGatePrompt(todos: readonly TodoItem[]): string {
  const st = todoStats(todos);
  const open = todos
    .filter((t) => t.status !== 'done')
    .slice(0, 6)
    .map((t) => `- [${t.status}] ${t.title}`)
    .join('\n');
  return [
    `[ALLINEA CHECKLIST PRIMA DI CHIUDERE — ${st.done}/${st.total} completate]`,
    'Hai modificato e verificato il codice ma la checklist ha ancora voci aperte:',
    open,
    '1. Chiama `update_todo` marcando `done` tutti i passi che hai realmente completato e verificato.',
    '2. Se restano passi non completati e parte della richiesta attuale, completali o segnala chiaramente cosa manca.',
  ].join('\n');
}

// ---------------------------------------------------------------- "continua" detection & resume context
const CONTINUE_RE =
  /^(?:(?:ok|okay|dai|va bene|perfetto|s[ìi]|si|bene|allora|ora|adesso|per favore|pls)\s*[,.:;-]?\s*)*(?:continua(?:re)?|prosegui(?:re)?|vai\s+avanti|avanti|procedi(?:re)?|riprendi(?:re)?|continue|keep\s+going|go\s+on|go\s+ahead|resume|proceed|carry\s+on|finish\s+it|finisci(?:lo)?|completa(?:lo)?)(?:\s+(?:pure|tu|da\s+dove\s+eri|col\s+task|con\s+il\s+task|il\s+lavoro|da\s+qui|adesso|ora|please))?[\s!.,;?]*$/i;

/** true for short user nudges like "continua", "vai avanti", "ok prosegui", "resume". */
export function isContinueMessage(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean || clean.startsWith('/') || clean.length > 64) return false;
  return CONTINUE_RE.test(clean);
}

export interface ResumeContextInput {
  todos: readonly TodoItem[];
  hasEditedFiles: boolean;
  wasInterrupted: boolean;
  goalText?: string | null;
}

/** Compact operational directive injected on "continua" turns so the agent resumes immediately from the exact step. */
export function buildResumeContext(inp: ResumeContextInput): string {
  const st = todoStats(inp.todos);
  const lines: string[] = ['<resume_context>'];
  lines.push(
    inp.wasInterrupted
      ? 'L’utente ha ripreso la sessione dopo un’interruzione ("continua"). Riprendi ESATTAMENTE da dove eri rimasto senza ricominciare dall’inizio.'
      : 'L’utente ti chiede di proseguire ("continua") sul lavoro in corso senza ripetere indagini o modifiche già completate.',
  );
  if (inp.goalText) {
    lines.push(`Obiettivo attivo: ${inp.goalText.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  }
  if (st.total > 0) {
    lines.push(`Stato checklist: ${st.done}/${st.total} completate (${st.pct}%).`);
    if (st.current) lines.push(`Passo corrente da eseguire/verificare: «${st.current.title}» [${st.current.status}].`);
    const nextPending = inp.todos.filter((t) => t.status === 'pending' && t.id !== st.current?.id).slice(0, 4);
    if (nextPending.length) {
      lines.push(`Prossimi passi: ${nextPending.map((t) => `«${t.title}»`).join(' → ')}`);
    }
    if (st.done === 0 && inp.hasEditedFiles) {
      lines.push(
        'ATTENZIONE: la checklist è ancora a 0/' +
          st.total +
          ' ma `<session_working_memory>` mostra file già modificati. Verifica subito cosa è già fatto, chiama `update_todo` per allineare le voci già concluse a `done`, poi esegui subito il passo successivo non completato.',
      );
    }
  } else {
    lines.push('Nessuna checklist ancora definita: se restano più passi, crea subito una checklist sintetica con `update_todo` e procedi.');
  }
  lines.push(
    'Regola di ripresa: NON rileggere intere cartelle né ripetere dump/comandi già eseguiti; leggi solo i dati mancanti (o l’archivio di compattazione indicato), applica la prossima modifica/verifica concreta e aggiorna `update_todo` appena concludi un passo.',
  );
  lines.push('</resume_context>');
  return lines.join('\n');
}
