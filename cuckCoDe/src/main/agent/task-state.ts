// Deterministic task-state block (pure). After a compaction the model must never rebuild "where we are" from memory:
// this block is rendered by the program from durable session state only (checklist, edits, last real command,
// failed attempts, archive pointers, the latest real user request) and is the single message that stands in for
// the compacted history. Model-written summaries are never an input here.
import type { TodoItem } from '../../shared/types';
import type { ChatMessage } from './chat-types';
import { CHARS_PER_TOKEN, SUMMARY_HEADER, truncateMiddle } from './context';

export const TASK_STATE_OPEN = '<stato_compito>';
export const TASK_STATE_CLOSE = '</stato_compito>';
export const MODEL_SUMMARY_LABEL = 'Riassunto del modello (non verificato):';
/** Replaces the goal text wherever it is repeated inside an instruction or an archived prompt. */
export const GOAL_PLACEHOLDER = '[obiettivo: nel prompt di sistema]';
export const TASK_STATE_RULE =
  'Questo stato è ricostruito dai dati reali della sessione. Se un dettaglio che ti serve non è qui, NON ricostruirlo a memoria: rileggi il file (read_file) o il turno archiviato (vault_read); se non lo trovi, dillo.';
export const TASK_STATE_MAX_TOKENS = 1800;
const MAX_CHARS = Math.floor(TASK_STATE_MAX_TOKENS * CHARS_PER_TOKEN);
/** Registry entries kept per chat (oldest dropped first). */
export const ARCHIVE_REFS_MAX = 400;
const POINTERS_SHOWN = 10;

/** One archived turn (`### Turno N` of a session archive), remembered across every compaction of a chat. */
export interface ArchiveRef {
  path: string;
  turn: number;
  label: string;
  at: number;
}

export interface TaskStateInput {
  /** Active /goal (phase working|audit) or null. Its text lives in the system prompt, never here. */
  goal: { cycle: number; maxCycles?: number; phase: string; text: string } | null;
  /** Latest real user request (verbatim, from the UI log). Used when no goal is active. */
  userRequest: string | null;
  /** The running turn's own instruction (user message, cycle / audit / recovery / fix-list prompt). */
  instruction: string | null;
  todos: readonly Pick<TodoItem, 'id' | 'title' | 'status'>[];
  edited: ReadonlyArray<{ file: string; added: number; deleted: number }>;
  verification: { command: string; ok: boolean; timedOut: boolean; tail: string } | null;
  /** Files edited after `verification` (all edited files when there is no verification); null = the order of some edit is unknown. */
  editedAfterVerification: readonly string[] | null;
  failed: ReadonlyArray<{ command: string; error: string; count: number }>;
  filesRead: readonly string[];
  /** Last non-empty assistant text. */
  lastNote: string;
  archive: readonly ArchiveRef[];
  /** Number of the compaction this block belongs to (an empty archive with compactions > 0 means older context is gone). */
  compactions: number;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

function clipLine(s: string, max: number): string {
  const t = oneLine(s);
  return t.length > max ? `${t.slice(0, Math.max(1, max - 1)).trimEnd()}…` : t;
}

function tailOf(s: string, max: number): string {
  const t = s.replace(/\s+\n/g, '\n').trim();
  return t.length > max ? `…${t.slice(t.length - max + 1)}` : t;
}

/** The instruction without the repeated goal text and without the checklist (the block lists it in full). */
function cleanInstruction(text: string, goalText: string | null): string {
  let s = text;
  const g = goalText?.trim() ?? '';
  if (g.length >= 30) s = s.split(g).join(GOAL_PLACEHOLDER);
  s = s.replace(/\nChecklist corrente:\n(?:- \[[^\]\n]+\][^\n]*\n?)+/g, '\n[checklist: vedi sotto]\n');
  return s.trim();
}

function checklistLines(todos: TaskStateInput['todos'], cap: number): string[] {
  if (todos.length === 0) return ['Checklist: vuota (nessuna voce definita).'];
  const done = todos.filter((t) => t.status === 'done').length;
  const head = `Checklist (${done}/${todos.length} completate):`;
  const line = (t: TaskStateInput['todos'][number], titleMax: number) => `- [${t.id}] ${t.status}: ${clipLine(t.title, titleMax)}`;
  const size = (ls: string[]) => ls.reduce((n, l) => n + l.length + 1, head.length);
  const open = todos.filter((t) => t.status !== 'done');
  const doneNote = done > 0 ? [`- (+${done} completate non elencate)`] : [];
  const tiers: string[][] = [
    todos.map((t) => line(t, 120)),
    [...open.map((t) => line(t, 120)), ...doneNote],
    [...open.map((t) => line(t, 60)), ...doneNote],
  ];
  for (const ls of tiers) if (size(ls) <= cap) return [head, ...ls];
  const kept: string[] = [];
  let used = size(doneNote) + 40;
  for (const t of open) {
    const l = line(t, 60);
    if (used + l.length + 1 > cap) break;
    kept.push(l);
    used += l.length + 1;
  }
  const hidden = open.length - kept.length;
  return [head, ...kept, ...(hidden > 0 ? [`- … +${hidden} voci aperte non elencate`] : []), ...doneNote];
}

function archiveLines(refs: readonly ArchiveRef[], compactions: number, shown: number): string[] {
  if (refs.length === 0) {
    return compactions > 0
      ? ['Archivio: nessuno. Il contesto più vecchio è stato riassunto o scartato senza copia: ciò che non è in questo blocco va riletto dai file.']
      : [];
  }
  const last = refs.slice(-shown);
  const older = refs.slice(0, refs.length - last.length);
  const lines = [
    'Archivio dei turni compattati (testo integrale nel vault: per i dettagli rileggi il turno con vault_read, non ricostruirlo a memoria):',
    ...last.map((r) => `- vault_read({path:"${r.path}", heading:"Turno ${r.turn}"}) — ${clipLine(r.label, 50)}`),
  ];
  if (older.length > 0) {
    const paths = [...new Set(older.map((r) => r.path))];
    lines.push(`- altri ${older.length} turni più vecchi in: ${paths.join(', ')}`);
  }
  return lines;
}

function render(i: TaskStateInput, scale: number): string {
  const cap = (n: number) => Math.max(120, Math.floor(n * scale));
  const lines: string[] = [
    TASK_STATE_OPEN,
    `Fotografia presa dal programma alla compattazione ${i.compactions}: i messaggi e gli esiti dei tool più recenti qui sotto prevalgono.`,
  ];

  // a. objective
  if (i.goal) {
    lines.push(`Obiettivo: vedi «OBIETTIVO DEL GOAL» nel prompt di sistema (ciclo ${i.goal.cycle}${i.goal.maxCycles ? `/${i.goal.maxCycles}` : ''}, fase ${i.goal.phase}).`);
  } else if (i.userRequest?.trim()) {
    lines.push('Ultima richiesta dell’utente (testo integrale):', truncateMiddle(i.userRequest.trim(), cap(1500)));
  }
  // b. current instruction
  if (i.instruction?.trim()) {
    const same = !i.goal && i.userRequest !== null && oneLine(i.userRequest) === oneLine(i.instruction);
    lines.push(same ? 'Istruzione corrente: è la richiesta dell’utente qui sopra.' : `Istruzione corrente (del turno in corso alla compattazione):\n${truncateMiddle(cleanInstruction(i.instruction, i.goal?.text ?? null), cap(1000))}`);
  }
  // c. checklist
  lines.push(...checklistLines(i.todos, cap(1300)));
  // d. edited files
  if (i.edited.length > 0) {
    const shown = i.edited.slice(-15).map((e) => (e.added || e.deleted ? `${e.file} (+${e.added}/-${e.deleted})` : e.file));
    const more = i.edited.length - shown.length;
    lines.push(`File modificati: ${shown.join(', ')}${more > 0 ? ` (+${more} altri)` : ''}`);
  } else {
    lines.push('File modificati: nessuno.');
  }
  // e. last verification
  if (i.verification) {
    const v = i.verification;
    const outcome = v.timedOut ? 'TIMEOUT' : v.ok ? 'PASS' : 'FAIL';
    lines.push(`Ultima verifica: \`${clipLine(v.command, 160)}\` → ${outcome}`);
    const out = tailOf(v.tail, cap(600));
    if (out) lines.push(`Output (ultime righe):\n${out}`);
  } else {
    lines.push('Ultima verifica: nessun comando registrato.');
  }
  const after = i.editedAfterVerification;
  lines.push(
    `Modifiche dopo l’ultima verifica: ${after === null ? 'sconosciuto' : after.length > 0 ? `sì (${after.slice(0, 8).join(', ')}${after.length > 8 ? `, +${after.length - 8}` : ''})` : 'no'}`,
  );
  // f. failed attempts
  if (i.failed.length > 0) {
    lines.push('Tentativi falliti (non ripeterli):');
    for (const f of i.failed.slice(0, 6)) lines.push(`- \`${clipLine(f.command, 100)}\`${f.count > 1 ? ` (${f.count}x)` : ''}: ${clipLine(f.error, 140)}`);
  }
  // g. files read
  if (i.filesRead.length > 0) {
    const names = i.filesRead.slice(-20);
    lines.push(`File letti (solo i nomi, il contenuto non è più nel contesto): ${tailOf(names.join(', '), cap(450))}`);
  }
  // h. last assistant note
  if (i.lastNote.trim()) lines.push(`Tua ultima nota (non verificata): ${truncateMiddle(oneLine(i.lastNote), cap(500))}`);
  // i. archive pointers
  lines.push(...archiveLines(i.archive, i.compactions, Math.max(3, Math.round(POINTERS_SHOWN * scale))));
  // j. rule
  lines.push(TASK_STATE_RULE, TASK_STATE_CLOSE);
  return lines.join('\n');
}

/** The `<stato_compito>` block, <= ~1.8k tokens: section caps shrink together when the inputs are large. */
export function buildTaskStateBlock(input: TaskStateInput): string {
  let text = '';
  for (const scale of [1, 0.75, 0.5, 0.3]) {
    text = render(input, scale);
    if (text.length <= MAX_CHARS) return text;
  }
  return text;
}

/** User message that replaces the compacted history: the state block, then (LLM path only) the labelled model summary. */
export function buildStateMessage(block: string, modelSummary?: string | null): ChatMessage {
  const summary = modelSummary?.trim();
  return { role: 'user', content: summary ? `${block}\n\n${MODEL_SUMMARY_LABEL}\n${summary}` : block };
}

/** Current state block or a legacy summary / goal pin of an older chat: regenerable, never archived as a turn. */
export function isStateMessage(m: ChatMessage): boolean {
  return m.role === 'user' && (m.content.startsWith(TASK_STATE_OPEN) || m.content.startsWith(SUMMARY_HEADER));
}

/** The model summary carried by a state message (or a legacy summary), without the block: '' when none. */
export function modelSummaryOf(m: ChatMessage): string {
  if (m.role !== 'user') return '';
  if (m.content.startsWith(TASK_STATE_OPEN)) {
    const at = m.content.indexOf(MODEL_SUMMARY_LABEL);
    return at < 0 ? '' : m.content.slice(at + MODEL_SUMMARY_LABEL.length).trim();
  }
  return m.content.startsWith(SUMMARY_HEADER) ? m.content.slice(SUMMARY_HEADER.length).trim() : '';
}

const INTERNAL_TURN_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^OBIETTIVO \/GOAL:/, 'avvio /goal'],
  [/^Continua autonomamente/, 'ciclo /goal'],
  [/^AUDIT OBBLIGATORIO/, 'audit di completamento /goal'],
  [/^RECUPERO AUTOMATICO/, 'recupero automatico /goal'],
  [/^VERIFICA DEL BLOCCO/, 'verifica del blocco /goal'],
  [/^CHIUSURA \/GOAL/, 'chiusura /goal (scadenza)'],
  [/^\[FRESH-EYES AUDIT/, 'correzioni dopo il Fresh-Eyes audit'],
  [/^\[VERIFICA OBBLIGATORIA/, 'gate: verifica obbligatoria'],
  [/^\[STUB \/ SEGNAPOSTO/, 'gate: segnaposto nel codice'],
  [/^\[ALLINEA CHECKLIST/, 'gate: allineamento checklist'],
  [/^(?:Riprendi dal punto di interruzione|La chiamata (?:a|al tool) |Hai esaurito il limite|Hai ragionato a lungo|Il ragionamento interno|La risposta è entrata)/, 'recupero da troncamento/loop'],
  [/^Il server LLM era temporaneamente offline/, 'ripresa dopo server offline'],
];

/** Says what an internal (non-user) prompt is, so an archive pointer never shows its first 60 characters. null = a real user request. */
export function internalTurnLabel(content: string): string | null {
  const t = content.trimStart();
  for (const [re, label] of INTERNAL_TURN_LABELS) if (re.test(t)) return label;
  return null;
}

const ARCHIVE_PATH_RE = /^_cuckCoDe\/Sessions\/[^"\\\n\r]+\.md$/;

/** Archive registry read back from a saved chat/session: only well-formed entries (the paths end up inside prompt text). */
export function sanitizeArchiveRefs(value: unknown): ArchiveRef[] {
  if (!Array.isArray(value)) return [];
  const out: ArchiveRef[] = [];
  for (const v of value as Array<Partial<ArchiveRef> | null>) {
    if (!v || typeof v.path !== 'string' || !ARCHIVE_PATH_RE.test(v.path) || !Number.isInteger(v.turn) || (v.turn as number) < 1) continue;
    out.push({ path: v.path, turn: v.turn as number, label: typeof v.label === 'string' ? clipLine(v.label, 60) : '', at: typeof v.at === 'number' ? v.at : 0 });
  }
  return out.slice(-ARCHIVE_REFS_MAX);
}
