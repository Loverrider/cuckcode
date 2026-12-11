// Night shift: the Markdown report every /goal leaves on disk (done, blocked, stopped, deadline or crash).
// `buildGoalReport` is pure; `writeGoalReport` only writes <root>/.cuckcode/reports/goal-YYYYMMDD-HHMM.md.
// While a goal runs, `writeGoalProgressReport` keeps a crash-safe live copy (goal-<start>-in-corso.md) updated every cycle,
// so a power loss or a frozen PC at night still leaves the state on disk; the final report replaces it.
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GoalPhase, TodoItem } from '../../shared/types';
import { stripLeadingCd } from '../vault/error-memory';

export { stripLeadingCd };

export interface GoalReportCheckpoint {
  branch: string | null;
  /** One entry per checkpoint commit, e.g. "a1b2c3d goal: ✓ Creare goal.txt". */
  commits: string[];
  /** Why checkpoints were off (null = they were on). */
  disabledReason: string | null;
}

export interface GoalReportData {
  goal: string;
  phase: GoalPhase;
  /** Human reason for the final phase (one line). */
  reason: string;
  startedAt: number;
  endedAt: number;
  cycles: number;
  recoveries: number;
  deadline?: number | null;
  todos: readonly TodoItem[];
  /** `git diff --stat <startCommit>` output, when available. */
  diffStat?: string | null;
  /** Fallback when no git diff is available. */
  touched: ReadonlyArray<{ file: string; added: number; deleted: number }>;
  /** Successful commands run by the agent, oldest first. */
  commands: readonly string[];
  /** Audit / Fresh-Eyes outcome, when known. */
  verification?: string | null;
  /** Signatures of failures never fixed (error tracker). */
  unresolved: readonly string[];
  checkpoint: GoalReportCheckpoint;
  modelSummary?: string | null;
}

const MAX_COMMANDS = 15;
const MAX_STAT_LINES = 60;
const MAX_UNRESOLVED = 6;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function dateStamp(t: Date): string {
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

export function formatDuration(msTotal: number): string {
  const totalMin = Math.max(0, Math.round(msTotal / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h} h ${pad(m)} min` : `${m} min`;
}

const PHASE_LABEL: Record<GoalPhase, string> = {
  working: 'in corso',
  audit: 'in audit',
  done: 'completato',
  blocked: 'bloccato',
  stopped: 'fermato',
  max_cycles: 'cicli esauriti',
};

function nextStep(d: GoalReportData, open: number): string {
  if (d.phase === 'done') {
    return d.checkpoint.branch
      ? `Rivedi il lavoro sul branch \`${d.checkpoint.branch}\` (diff e commit) e fai merge se è tutto a posto.`
      : 'Rivedi le modifiche (git diff) e verifica a mano il risultato.';
  }
  if (d.phase === 'blocked') return 'Risolvi il blocco indicato in PROBLEMI APERTI, poi rilancia /goal per proseguire dalle voci non completate.';
  return open > 0 ? `Rilancia /goal per proseguire dalle ${open} voci non completate.` : 'Rivedi le modifiche e rilancia /goal se serve altro lavoro.';
}

/** Italian Markdown report. Every section is always present; missing data is stated, never invented. */
export function buildGoalReport(d: GoalReportData): string {
  const lines: string[] = [];
  const done = d.todos.filter((t) => t.status === 'done').length;
  const open = d.todos.length - done;

  const live = d.phase === 'working' || d.phase === 'audit';
  const title = live ? `# Report /goal (IN CORSO) — aggiornato ${dateStamp(new Date(d.endedAt))}` : `# Report /goal — ${dateStamp(new Date(d.endedAt))}`;
  lines.push(title, '', `**Obiettivo:** ${d.goal.replace(/\s+/g, ' ').trim()}`, '');

  lines.push('## STATO');
  lines.push(`- ${live ? 'Fase all’ultimo aggiornamento' : 'Fase finale'}: ${PHASE_LABEL[d.phase] ?? d.phase} (${d.phase}) — ${d.reason || 'nessun motivo registrato'}`);
  lines.push(`- Durata: ${formatDuration(d.endedAt - d.startedAt)} (dal ${dateStamp(new Date(d.startedAt))})`);
  lines.push(`- Cicli: ${d.cycles}`);
  lines.push(`- Recuperi automatici: ${d.recoveries}`);
  if (d.deadline != null) lines.push(`- Scadenza: ${dateStamp(new Date(d.deadline))}`);
  lines.push('');

  lines.push('## CHECKLIST');
  if (d.todos.length === 0) lines.push('Nessuna checklist tracciata.');
  else {
    lines.push(`${done}/${d.todos.length} voci completate.`);
    for (const t of d.todos) lines.push(`- ${t.status === 'done' ? '✓' : t.status === 'in_progress' ? '◐' : '○'} ${t.title}`);
  }
  lines.push('');

  lines.push('## FILE MODIFICATI');
  const stat = d.diffStat?.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  if (stat) {
    const statLines = stat.split(/\r?\n/);
    lines.push('```', ...statLines.slice(0, MAX_STAT_LINES));
    if (statLines.length > MAX_STAT_LINES) lines.push(`… altre ${statLines.length - MAX_STAT_LINES} righe`);
    lines.push('```');
  } else if (d.touched.length > 0) {
    for (const f of d.touched) lines.push(`- ${f.file} (+${f.added}/-${f.deleted})`);
  } else lines.push('Nessun file modificato.');
  lines.push('');

  lines.push('## COMANDI ESEGUITI');
  const cmds: string[] = []; // last occurrence wins, most recent MAX_COMMANDS unique ones, oldest first
  for (let i = d.commands.length - 1; i >= 0 && cmds.length < MAX_COMMANDS; i--) {
    const c = stripLeadingCd(d.commands[i]);
    if (!cmds.includes(c)) cmds.unshift(c);
  }
  if (cmds.length === 0) lines.push('Nessun comando di build/test eseguito con successo.');
  else for (const c of cmds) lines.push(`- \`${c.replace(/`/g, "'")}\``);
  lines.push('');

  lines.push('## VERIFICHE');
  lines.push(d.verification?.trim() || 'Nessun esito di audit disponibile (il goal non ha raggiunto la fase di verifica finale).');
  lines.push('');

  lines.push('## PROBLEMI APERTI');
  const problems: string[] = [];
  if (d.phase !== 'done' && !live) problems.push(`Motivo della fine: ${d.reason || 'non registrato'}`);
  const unresolved = [...new Set(d.unresolved.map((u) => stripLeadingCd(u)))];
  for (const u of unresolved.slice(-MAX_UNRESOLVED)) problems.push(`Errore non risolto: ${u}`);
  if (unresolved.length > MAX_UNRESOLVED) problems.push(`… e altri ${unresolved.length - MAX_UNRESOLVED} errori più vecchi (dettagli nella chat del goal)`);
  for (const t of d.todos) if (t.status !== 'done') problems.push(`Voce non completata: ${t.title}`);
  if (problems.length === 0) lines.push('Nessun problema aperto.');
  else for (const p of problems) lines.push(`- ${p}`);
  lines.push('');

  lines.push('## CHECKPOINT GIT');
  if (d.checkpoint.disabledReason) lines.push(`Checkpoint disattivati: ${d.checkpoint.disabledReason}.`);
  if (d.checkpoint.branch) lines.push(`Branch: \`${d.checkpoint.branch}\``);
  if (d.checkpoint.commits.length > 0) for (const c of d.checkpoint.commits) lines.push(`- ${c}`);
  else if (!d.checkpoint.disabledReason) lines.push('Nessun commit di checkpoint creato.');
  lines.push('');

  lines.push('## RIEPILOGO DEL MODELLO');
  lines.push(d.modelSummary?.trim() || 'Non disponibile.');
  lines.push('');

  lines.push('## PROSSIMO PASSO');
  lines.push(nextStep(d, open));
  lines.push('');
  return lines.join('\n');
}

const EXCLUDE_ENTRY = '.cuckcode/';

/** The directory holding `info/exclude` for this workspace (handles linked worktrees); null when it is not a git checkout. */
async function gitInfoDir(root: string): Promise<string | null> {
  const dotGit = path.join(root, '.git');
  let st;
  try {
    st = await fs.stat(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return path.join(dotGit, 'info');
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, 'utf8'));
    if (!m) return null;
    const gitDir = path.resolve(root, m[1].trim());
    const common = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
    return path.join(common ? path.resolve(gitDir, common) : gitDir, 'info');
  } catch {
    return null;
  }
}

/** Adds `.cuckcode/` to `.git/info/exclude` (never to the user's .gitignore) so reports never end up in commits. */
export async function ensureReportsExcluded(root: string): Promise<void> {
  const info = await gitInfoDir(root);
  if (!info) return;
  const file = path.join(info, 'exclude');
  const current = await fs.readFile(file, 'utf8').catch(() => null);
  if (current === null && !(await fs.stat(info).then(() => true, () => false))) return;
  if (current !== null && current.split(/\r?\n/).some((l) => l.trim() === EXCLUDE_ENTRY || l.trim() === '.cuckcode')) return;
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  await fs.appendFile(file, `${prefix}${EXCLUDE_ENTRY}\n`, 'utf8');
}

function fileStamp(t: Date): string {
  return `${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}`;
}

/** Writes `data` and flushes it to the disk before returning (an unflushed file can read back as zeros after a power loss). */
async function writeFlushed(file: string, data: string, flag: 'w' | 'wx'): Promise<void> {
  const fh = await fs.open(file, flag);
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Crash-safe replace: temp file + fsync + rename, so the target is either the old or the new full content, never half/zeros. */
export async function writeFileDurable(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFlushed(tmp, data, 'w');
  await fs.rename(tmp, file);
}

/** Root-relative path of the live report of the goal started at `startedAt`. */
export function progressReportRel(startedAt: number): string {
  return `.cuckcode/reports/goal-${fileStamp(new Date(startedAt))}-in-corso.md`;
}

/** Rewrites the live report of a running goal (crash-safe) and returns its root-relative path. */
export async function writeGoalProgressReport(root: string, markdown: string, startedAt: number): Promise<string> {
  const rel = progressReportRel(startedAt);
  await fs.mkdir(path.join(root, '.cuckcode', 'reports'), { recursive: true });
  await writeFileDurable(path.join(root, rel), markdown);
  await ensureReportsExcluded(root).catch(() => undefined);
  return rel;
}

/** Deletes the live report once the final one is on disk. */
export async function removeGoalProgressReport(root: string, startedAt: number): Promise<void> {
  await fs.rm(path.join(root, progressReportRel(startedAt)), { force: true });
}

/** Writes the report to `<root>/.cuckcode/reports/goal-YYYYMMDD-HHMM.md` (flushed to disk) and returns its root-relative path. */
export async function writeGoalReport(root: string, markdown: string, now: Date): Promise<string> {
  const dir = path.join(root, '.cuckcode', 'reports');
  await fs.mkdir(dir, { recursive: true });
  const stamp = fileStamp(now);
  let name = `goal-${stamp}.md`;
  for (let i = 2; ; i++) {
    try {
      await writeFlushed(path.join(dir, name), markdown, 'wx');
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || i > 50) throw err;
      name = `goal-${stamp}-${i}.md`;
    }
  }
  await ensureReportsExcluded(root).catch(() => undefined);
  return `.cuckcode/reports/${name}`;
}
