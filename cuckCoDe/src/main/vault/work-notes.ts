// Pure builders/parsers for the notes cuckCoDe saves in the user's vault about its own work (no I/O):
//   _cuckCoDe/Plans/<date>-<slug>.md   a /plan result the user can edit in Obsidian before /approve (fonte: modello)
//   _cuckCoDe/Goals/<date>-<slug>.md   the outcome of a /goal (fonte: verificato only when the goal ended 'done')
// The `## Piano` body is the single source of truth /approve executes; everything else is metadata the app rewrites by line.
import type { GoalPhase } from '../../shared/types';
import { pathLink } from './memory-notes';
import { isPlanNotePath, MEMORY_PROJECTS_DIR, slugify } from './vault-paths';
import { dateStamp, projectLinkValue, yamlList, yamlScalar } from './writeback';

export type PlanState = 'bozza' | 'approvato' | 'eseguito' | 'interrotto';

export const PLAN_HEADING = 'Piano';
export const PLAN_NOTES_HEADING = 'Note del vault usate';
export const PLAN_OUTCOME_HEADING = 'Esito';
export const PLAN_OUTCOME_PLACEHOLDER = '_in attesa_';
export const PLAN_EDIT_HINT = '> Puoi modificare il piano qui in Obsidian prima di approvarlo: /approve esegue la versione salvata in questa nota.';
const TITLE_MAX = 80;

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYY-MM-DD-HHMM` (local time). */
export function dateTimeStamp(d: Date): string {
  return `${dateStamp(d)}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Title of a plan note: first non-empty line of the /plan request, squashed, at most 80 chars. */
export function planTitleFrom(request: string): string {
  const first = request.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const t = oneLine(first.replace(/^\s*\/plan\b\s*/i, ''));
  if (!t) return 'Piano senza titolo';
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t;
}

/** File base name `YYYY-MM-DD-<slug>` of a plan note (uniqueness suffix handled by writeNewNote). */
export function planNoteBase(now: Date, title: string): string {
  return `${dateStamp(now)}-${slugify(title, 60)}`;
}

/** Splits markdown into lines and flags the ones inside a fenced code block (``` / ~~~). */
function fenceFlags(lines: readonly string[]): boolean[] {
  const inFence: boolean[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const m = /^\s*(```+|~~~+)/.exec(line);
    if (fence === null) {
      inFence.push(false);
      if (m) fence = m[1][0];
    } else {
      inFence.push(true);
      if (m && m[1][0] === fence) fence = null;
    }
  }
  return inFence;
}

const H2_RE = /^##[ \t]/;

/** Keeps `## ` headings of the plan from being read as section boundaries of the note: demotes them to `###` (outside code fences). */
function demoteLevel2(text: string): string {
  const lines = text.split('\n');
  const flags = fenceFlags(lines);
  return lines.map((l, i) => (!flags[i] && H2_RE.test(l) ? `#${l}` : l)).join('\n');
}

export interface PlanNoteInput {
  plan: string;
  title: string;
  project: string;
  /** Hub note base name (`_cuckCoDe/Projects/<hub>.md`); defaults to the project name. */
  hub?: string;
  chatId: string;
  now: Date;
  /** Vault notes injected/read during the plan turn. */
  notes: ReadonlyArray<{ path: string; title: string }>;
}

export function buildPlanNote(i: PlanNoteInput): string {
  const fm = [
    '---',
    'tipo: piano',
    'stato: bozza',
    `progetto: ${yamlScalar(projectLinkValue(i.project, i.hub))}`,
    `creato: ${yamlScalar(i.now.toISOString())}`,
    `chat: ${yamlScalar(i.chatId)}`,
    'fonte: modello',
    `tags: ${yamlList(['cuckcode', 'cuckcode/piano', `progetto/${slugify(i.project, 40)}`])}`,
    '---',
  ];
  const seen = new Set<string>();
  const notes = i.notes.filter((n) => (seen.has(n.path) ? false : (seen.add(n.path), true)));
  return [
    ...fm,
    `# Piano — ${oneLine(i.title).slice(0, TITLE_MAX)}`,
    '',
    PLAN_EDIT_HINT,
    '',
    `## ${PLAN_HEADING}`,
    '',
    demoteLevel2(i.plan.replace(/\r\n/g, '\n').trim()),
    '',
    ...(notes.length ? [`## ${PLAN_NOTES_HEADING}`, '', ...notes.map((n) => `- ${pathLink(n.path, n.title)}`), ''] : []),
    `## ${PLAN_OUTCOME_HEADING}`,
    '',
    PLAN_OUTCOME_PLACEHOLDER,
    '',
  ].join('\n');
}

interface Section {
  /** Index of the heading line. */
  head: number;
  /** Index of the first line after the section (next `## ` heading or end). */
  end: number;
}

function findSection(lines: readonly string[], heading: string): Section | null {
  const flags = fenceFlags(lines);
  const re = new RegExp(`^##[ \\t]+${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*\\r?$`);
  const head = lines.findIndex((l, i) => !flags[i] && re.test(l));
  if (head < 0) return null;
  let end = lines.length;
  for (let j = head + 1; j < lines.length; j++) {
    if (!flags[j] && H2_RE.test(lines[j])) {
      end = j;
      break;
    }
  }
  return { head, end };
}

/** Body of the `## Piano` section (up to the next `## ` heading), trimmed. null = section missing. */
export function extractPlanSection(markdown: string): string | null {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const sec = findSection(lines, PLAN_HEADING);
  return sec ? lines.slice(sec.head + 1, sec.end).join('\n').trim() : null;
}

/** Rewrites only the `stato:` frontmatter line (everything else stays byte-identical). Unchanged when there is none. */
export function setPlanState(content: string, state: PlanState): string {
  const m = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(content);
  if (!m) return content;
  const lines = content.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, '').trimEnd();
    if (l === '---' || l === '...') return content;
    if (/^stato:/.test(l)) {
      lines[i] = `stato: ${state}${lines[i].endsWith('\r') ? '\r' : ''}`;
      return lines.join('\n');
    }
  }
  return content;
}

export interface PlanOutcome {
  state: PlanState;
  date: string;
  files: readonly string[];
  commands: readonly string[];
}

const MAX_OUTCOME_ITEMS = 20;
const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``;

export function renderPlanOutcome(o: PlanOutcome): string {
  const list = (items: readonly string[]): string => {
    if (items.length === 0) return 'nessuno';
    const shown = items.slice(0, MAX_OUTCOME_ITEMS).map(code).join(', ');
    return items.length > MAX_OUTCOME_ITEMS ? `${shown} … (+${items.length - MAX_OUTCOME_ITEMS})` : shown;
  };
  return [
    `- Data: ${o.date}`,
    `- Stato: ${o.state}`,
    `- File toccati: ${list(o.files)}`,
    `- Verifiche riuscite (exit 0): ${list(o.commands)}`,
  ].join('\n');
}

/** Replaces the body of `## Esito` (appends the section when the user removed it). Never touches `## Piano`. */
export function setPlanOutcome(content: string, outcome: string): string {
  const lines = content.split('\n');
  const sec = findSection(lines, PLAN_OUTCOME_HEADING);
  if (!sec) return `${content.replace(/\s+$/, '')}\n\n## ${PLAN_OUTCOME_HEADING}\n\n${outcome}\n`;
  return [...lines.slice(0, sec.head + 1), '', outcome, '', ...lines.slice(sec.end)].join('\n').replace(/\n+$/, '\n');
}

// ---------------------------------------------------------------- goal notes
/** File base name `YYYY-MM-DD-HHMM-<slug>` of a goal note. */
export function goalNoteBase(now: Date, goalText: string): string {
  return `${dateTimeStamp(now)}-${slugify(oneLine(goalText), 60)}`;
}

export interface GoalNoteInput {
  /** The same markdown as the workspace report. */
  reportMarkdown: string;
  phase: GoalPhase;
  project: string;
  hub?: string;
  /** Absolute path of the workspace report. */
  reportPath: string;
  /** Vault paths of the plan notes (`_cuckCoDe/Plans/...`) this goal came from. */
  plans: readonly string[];
  /** Vault paths of the Decisions/Fixes notes saved while the goal ran. */
  lessons: readonly string[];
}

/** `[[_cuckCoDe/Plans/...]]` links already written in a goal text (valid plan note paths only), deduplicated. */
export function planLinksIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\[\[\s*(_cuckCoDe\/Plans\/[^\]|#\n]+?)(?:\.md)?\s*(?:[|#][^\]]*)?\]\]/g)) {
    const rel = `${m[1].trim()}.md`;
    if (isPlanNotePath(rel) && !out.includes(rel)) out.push(rel);
  }
  return out;
}

export function buildGoalNote(i: GoalNoteInput): string {
  const fm = [
    '---',
    'tipo: goal',
    `esito: ${i.phase}`,
    `progetto: ${yamlScalar(projectLinkValue(i.project, i.hub))}`,
    `fonte: ${i.phase === 'done' ? 'verificato' : 'modello'}`,
    `report: ${yamlScalar(i.reportPath)}`,
    `tags: ${yamlList(['cuckcode', 'cuckcode/goal', `progetto/${slugify(i.project, 40)}`])}`,
    '---',
  ];
  const lesson = (rel: string): string => `- ${rel.startsWith('_cuckCoDe/Decisions/') ? 'Decisione' : 'Fix'}: ${pathLink(rel)}`;
  return [
    ...fm,
    i.reportMarkdown.replace(/\s+$/, ''),
    '',
    '## Collegamenti',
    '',
    `- Progetto: ${pathLink(`${MEMORY_PROJECTS_DIR}/${i.hub ?? i.project}.md`, i.project)}`,
    ...i.plans.map((p) => `- Piano: ${pathLink(p)}`),
    ...i.lessons.map(lesson),
    '',
  ].join('\n');
}
