// Write-back (pure builders + guarded save): LessonDraft for Fixes / Decisions / model proposals. Only _cuckCoDe/.
import { randomUUID } from 'node:crypto';
import type { LessonCategory, LessonDraft, TodoItem, VaultTurnContext } from '../../shared/types';
import type { ChatMessage } from '../agent/chat-types';
import type { FixedEvent } from './error-memory';
import { pathLink } from './memory-notes';
import { MEMORY_PROJECTS_DIR, isInWriteDir, slugify, writeNewNote, type LessonDir } from './vault-paths';

export const FIX_SUMMARY_MARKER = 'SCHEDA FIX';

export function yamlScalar(v: string): string {
  return JSON.stringify(v.replace(/\r?\n/g, ' ').trim());
}

export function yamlList(items: readonly string[]): string {
  return `[${items.map((s) => JSON.stringify(s)).join(', ')}]`;
}

export function buildFrontmatter(entries: ReadonlyArray<readonly [string, string | readonly string[]]>): string {
  const lines = entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? yamlScalar(v) : yamlList(v)}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

export function dateStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A vault note a lesson links to: vault-relative path (resolved, existing) + display title. */
export interface LinkNote {
  path: string;
  title: string;
}

/** Path-form wikilinks (`[[dir/Note|Title]]`), deduplicated by path: they never break on duplicate or renamed titles. */
export function noteLinks(notes: readonly LinkNote[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of notes) {
    if (!n.path || seen.has(n.path)) continue;
    seen.add(n.path);
    out.push(pathLink(n.path, n.title));
  }
  return out;
}

/**
 * Notes a Fix / Decision links to: only notes actually used — opened with vault_read, or cited by the user / the goal
 * note (`spec` channel). Notes that BM25 merely injected are left out: on a real run an INI-parser fix got linked to
 * "Database NoSQL", "Roblox DataStore" and "GraphQL" (shared words like key/section/value), false edges that mislead
 * whoever reads the vault later. Also never rules, error-memory hits, the context script or `_cuckCoDe/` notes.
 */
export function linkNotesFromTurn(turn: VaultTurnContext | null, read: readonly LinkNote[] = [], max = 6): LinkNote[] {
  const out: LinkNote[] = [];
  const add = (n: LinkNote): void => {
    if (out.length >= max || !/\.md$/i.test(n.path) || isInWriteDir(n.path) || out.some((o) => o.path === n.path)) return;
    out.push(n);
  };
  for (const n of read) add(n);
  for (const i of turn?.injections ?? []) {
    if (i.channel !== 'spec' || i.path === 'vault-context.cjs' || /^Regole /.test(i.title)) continue;
    add({ path: i.path, title: i.title });
  }
  return out;
}

/** Path-form wikilink to the project hub: the form the hubs match on (`noteBelongsToProject`). */
export function projectLinkValue(project: string, hub?: string): string {
  return `[[${MEMORY_PROJECTS_DIR}/${hub ?? project}|${project.replace(/[[\]|#^]/g, ' ').trim() || project}]]`;
}

/** `progetto` (path-form wikilink to the project hub) + Obsidian tags, shared by Fix and Decision notes. */
function projectLinkEntries(project: string, kind: 'fix' | 'decisione', hub?: string): Array<readonly [string, string | readonly string[]]> {
  return [
    ['progetto', projectLinkValue(project, hub)],
    ['tags', ['cuckcode', `cuckcode/${kind}`]],
  ];
}

const statText = (e: { added: number; deleted: number }) => `+${e.added} −${e.deleted}`;

function mergeEdits(edits: FixedEvent['edits']): Array<{ file: string; added: number; deleted: number }> {
  const m = new Map<string, { file: string; added: number; deleted: number }>();
  for (const e of edits) {
    const cur = m.get(e.file) ?? { file: e.file, added: 0, deleted: 0 };
    cur.added += e.added;
    cur.deleted += e.deleted;
    m.set(e.file, cur);
  }
  return [...m.values()];
}

/** Deterministic root_cause / verified_fix when the LLM summary is unavailable. */
export function fallbackFixSummary(fixed: FixedEvent): { rootCause: string; verifiedFix: string } {
  const files = mergeEdits(fixed.edits);
  return {
    rootCause: `non riassunta dal modello; errore: ${fixed.signature.text.split(' | ')[0].slice(0, 160)}`,
    verifiedFix: `modificati ${files.map((f) => `${f.file} (${statText(f)})`).join(', ') || 'nessun file'}; verificato con \`${fixed.command}\` (exit 0)`,
  };
}

export function buildFixSummaryRequest(fixed: FixedEvent): ChatMessage[] {
  const files = mergeEdits(fixed.edits).map((f) => `${f.file} (${statText(f)})`).join(', ');
  return [
    {
      role: 'system',
      content: 'Sei un assistente che scrive schede di errori risolti per un vault di note. Rispondi SOLO con due righe in italiano, senza altro testo.',
    },
    {
      role: 'user',
      content:
        `${FIX_SUMMARY_MARKER}: un comando è fallito e poi è riuscito dopo delle modifiche.\n` +
        `Comando: ${fixed.command}\nErrore (estratto):\n${fixed.failureOutput.slice(0, 1500)}\nFile modificati: ${files || 'n/d'}\n\n` +
        'Rispondi esattamente con:\nCausa radice: <una frase>\nFix verificato: <una frase>',
    },
  ];
}

export function parseFixSummary(text: string): { rootCause: string; verifiedFix: string } | null {
  const cause = /causa\s+radice\s*:\s*(.+)/i.exec(text);
  const fix = /fix\s+verificato\s*:\s*(.+)/i.exec(text);
  if (!cause || !fix) return null;
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 400);
  const rootCause = clean(cause[1]);
  const verifiedFix = clean(fix[1]);
  return rootCause && verifiedFix ? { rootCause, verifiedFix } : null;
}

function errorExcerpt(output: string): string {
  const lines = output.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.slice(0, 24).join('\n').slice(0, 2500);
}

export interface FixDraftInput {
  fixed: FixedEvent;
  rootCause: string;
  verifiedFix: string;
  project: string;
  stack: readonly string[];
  /** Titles of the notes injected in the turn. */
  linkNotes: readonly LinkNote[];
  /** Hub note base name (`_cuckCoDe/Projects/<hub>.md`); defaults to the project name. */
  projectHub?: string;
  now?: Date;
}

export function buildFixDraft(i: FixDraftInput): LessonDraft {
  const now = i.now ?? new Date();
  const files = mergeEdits(i.fixed.edits);
  const links = noteLinks(i.linkNotes);
  const short = i.fixed.signature.text.split(' | ')[0].slice(0, 70);
  const title = `Fix ${short}`;
  const fm = buildFrontmatter([
    ['type', 'fix'],
    ['fonte', 'verificato'],
    ...projectLinkEntries(i.project, 'fix', i.projectHub),
    ['error_signature', i.fixed.signature.text],
    ['error_key', i.fixed.signature.key],
    ['root_cause', i.rootCause],
    ['verified_fix', i.verifiedFix],
    ['stack', i.stack],
    ['verified_at', now.toISOString()],
    ['project', i.project],
    ['links', links],
  ]);
  const body = [
    `# ${title}`,
    '',
    `**Comando:** \`${i.fixed.command}\``,
    '',
    '## Errore',
    '```',
    errorExcerpt(i.fixed.failureOutput),
    '```',
    '',
    '## File modificati',
    ...(files.length ? files.map((f) => `- \`${f.file}\` (${statText(f)})`) : ['- (nessuno)']),
    '',
    '## Verifica riuscita',
    `\`${i.fixed.command}\` → exit 0`,
    '',
    '## Collegamenti',
    ...(links.length ? links.map((l) => `- ${l}`) : ['- (nessuno)']),
    '',
  ].join('\n');
  return { id: randomUUID(), category: 'Fixes', title, content: fm + body, links, createdAt: now.getTime(), source: 'error-fixed', savedPath: null };
}

export interface DecisionDraftInput {
  goal: string;
  todos: readonly TodoItem[];
  files: ReadonlyArray<{ file: string; added: number; deleted: number }>;
  verifications: readonly string[];
  project: string;
  linkNotes: readonly LinkNote[];
  /** Hub note base name (`_cuckCoDe/Projects/<hub>.md`); defaults to the project name. */
  projectHub?: string;
  now?: Date;
}

export function buildDecisionDraft(i: DecisionDraftInput): LessonDraft {
  const now = i.now ?? new Date();
  const links = noteLinks(i.linkNotes);
  const title = `Decisione ${i.goal.replace(/\s+/g, ' ').trim().slice(0, 70)}`;
  const fm = buildFrontmatter([
    ['type', 'decision'],
    ['fonte', 'verificato'],
    ...projectLinkEntries(i.project, 'decisione', i.projectHub),
    ['goal', i.goal.replace(/\s+/g, ' ').trim().slice(0, 300)],
    ['completed_at', now.toISOString()],
    ['project', i.project],
    ['links', links],
  ]);
  const body = [
    `# ${title}`,
    '',
    '## Obiettivo',
    i.goal.trim(),
    '',
    '## Checklist finale',
    ...(i.todos.length ? i.todos.map((t) => `- [${t.status === 'done' ? 'x' : ' '}] ${t.title}`) : ['- (nessuna)']),
    '',
    '## File cambiati',
    ...(i.files.length ? i.files.map((f) => `- \`${f.file}\` (${statText(f)})`) : ['- (nessuno)']),
    '',
    '## Verifiche eseguite',
    ...(i.verifications.length ? i.verifications.slice(0, 20).map((v) => `- \`${v}\``) : ['- (nessuna registrata)']),
    '',
    '## Collegamenti',
    ...(links.length ? links.map((l) => `- ${l}`) : ['- (nessuno)']),
    '',
  ].join('\n');
  return { id: randomUUID(), category: 'Decisions', title, content: fm + body, links, createdAt: now.getTime(), source: 'goal-complete', savedPath: null };
}

export interface ProposalInput {
  category: LessonCategory;
  title: string;
  content: string;
  /** Already resolved against the vault index by the caller: unresolvable (invented) titles never reach here. */
  linkNotes: readonly LinkNote[];
  project: string;
  now?: Date;
}

/** Strips a model-supplied frontmatter block (the model must not forge `type: fix` / `error_signature` fields). */
export function stripFrontmatter(text: string): string {
  return text.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '').trim();
}

export function buildProposalDraft(i: ProposalInput): LessonDraft {
  const now = i.now ?? new Date();
  const title = i.title.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Nota proposta';
  const links = noteLinks(i.linkNotes);
  const fm = buildFrontmatter([
    ['type', 'proposal'],
    ['category', i.category],
    ['source', 'model-proposal'],
    ['fonte', 'modello'],
    ['proposed_at', now.toISOString()],
    ['project', i.project],
    ['links', links],
  ]);
  const body = `# ${title}\n\n${stripFrontmatter(i.content).slice(0, 12000)}\n${links.length ? `\n## Collegamenti\n${links.map((l) => `- ${l}`).join('\n')}\n` : ''}`;
  return { id: randomUUID(), category: i.category, title, content: fm + body, links, createdAt: now.getTime(), source: 'model-proposal', savedPath: null };
}

/** File base name `YYYY-MM-DD-<slug>` (the extension and uniqueness suffix are handled by writeNewNote). */
export function lessonFileBase(draft: LessonDraft): string {
  return `${dateStamp(new Date(draft.createdAt))}-${slugify(draft.title, 60)}`;
}

/** Writes the draft under <vault>/_cuckCoDe/<category>/ — never elsewhere, never overwriting. Returns the vault-relative path. */
export async function saveLessonDraft(vaultRoot: string, draft: LessonDraft): Promise<string> {
  const dir = draft.category as LessonDir;
  return writeNewNote(vaultRoot, dir, lessonFileBase(draft), draft.content);
}
