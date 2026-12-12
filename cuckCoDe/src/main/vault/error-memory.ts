// Error memory (pure): normalized error signatures, lookup in _cuckCoDe/Fixes + BM25, failed -> fixed tracking.
import { createHash } from 'node:crypto';
import { tokenize } from './bm25';
import type { IndexedNote, VaultIndex } from './indexer';
import { fmString, isModelProposal } from './markdown';
import { queryTokens } from './ranker';
import { isGeneratedMemoryNote } from './vault-paths';

export interface ErrorSignature {
  /** Normalized text of up to 3 error lines. */
  text: string;
  /** sha1(text)[:12] */
  key: string;
  tokens: string[];
}

const ERROR_LINE_RE =
  /error|exception|failed|fatal|TS\d{4}|LNK\d{4}|C\d{4}:|undefined reference|multiple definition|cannot|not found|undefined|traceback|panic|assert(?:ion)?\s+failed|EFI_[A-Z_]+/i;
const ERROR_CODE_RE = /\bE[A-Z]{3,}\b/; // ENOENT, EACCES ... (case-sensitive on purpose)
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g; // eslint-disable-line no-control-regex
const SOURCE_EXT =
  'ts|tsx|js|jsx|mjs|cjs|json|py|cs|rs|go|java|kt|css|scss|html|md|ps1|cpp|cc|cxx|c|h|hpp|hh|asm|s|nasm|efi|inf|dsc|dec|fdf|ld|lds|mk|cmake|lua|luau|rb|php|vue|svelte|yml|yaml|toml|sh|bat|cmd|lock';

export function normalizeErrorLine(line: string): string {
  return line
    .replace(ANSI_RE, '')
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '<s>')
    .replace(/(?:[A-Za-z]:)?[\\/]?(?:[\w.@~$-]+[\\/])+[\w.@$-]*/g, '<path>')
    .replace(new RegExp(`\\b[\\w.-]+\\.(?:${SOURCE_EXT})\\b`, 'gi'), '<path>')
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/(?<![A-Za-z_\d])\d+(?:\.\d+)*/g, '<n>')
    .replace(/(?:<n>[:,]\s*)+<n>/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Signature of a failing command's output: first 3 error-like lines, normalized. null when nothing looks like an error. */
export function errorSignature(output: string): ErrorSignature | null {
  const picked: string[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.length > 600) continue;
    if (ERROR_LINE_RE.test(line) || ERROR_CODE_RE.test(line)) {
      picked.push(normalizeErrorLine(line));
      if (picked.length >= 3) break;
    }
  }
  if (picked.length === 0) return null;
  const text = picked.join(' | ').toLowerCase();
  const key = createHash('sha1').update(text).digest('hex').slice(0, 12);
  const tokens = [...new Set(tokenize(text).filter((t) => t !== 'path' && t !== 'hex'))];
  return { text, key, tokens };
}

export function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export const JACCARD_THRESHOLD = 0.45;
export const BM25_COVERAGE_THRESHOLD = 0.6;
export const FIXES_PREFIX = '_cuckCoDe/Fixes/';
const MAX_MATCH_CHARS = 1400; // ~400 tokens

export interface ErrorMatch {
  path: string;
  title: string;
  heading: string | null;
  kind: 'key' | 'jaccard' | 'bm25';
  score: number;
  rootCause: string;
  verifiedFix: string;
  excerpt: string;
}

function fixSignatureTokens(n: IndexedNote): string[] {
  const sig = fmString(n.frontmatter, 'error_signature');
  return sig ? [...new Set(tokenize(sig.toLowerCase()).filter((t) => t !== 'path' && t !== 'hex'))] : [];
}

/** Lookup: Fixes cards by key / Jaccard first, then BM25 over the rest of the vault (with token coverage guard). */
export function lookupError(index: VaultIndex, sig: ErrorSignature, excluded: ReadonlySet<string> = new Set()): ErrorMatch | null {
  let best: { note: IndexedNote; kind: 'key' | 'jaccard'; score: number } | null = null;
  for (const n of index.notes.values()) {
    if (excluded.has(n.path) || isModelProposal(n.frontmatter)) continue; // a model proposal is never a verified fix
    const hasSig = fmString(n.frontmatter, 'error_signature') || fmString(n.frontmatter, 'error_key');
    if (!n.path.startsWith(FIXES_PREFIX) && !(hasSig && fmString(n.frontmatter, 'type') === 'fix')) continue;
    if (fmString(n.frontmatter, 'error_key') === sig.key) {
      best = { note: n, kind: 'key', score: 1 };
      break;
    }
    const j = jaccard(sig.tokens, fixSignatureTokens(n));
    if (j >= JACCARD_THRESHOLD && (!best || j > best.score)) best = { note: n, kind: 'jaccard', score: j };
  }
  if (best) {
    const n = best.note;
    return {
      path: n.path,
      title: n.title,
      heading: null,
      kind: best.kind,
      score: best.score,
      rootCause: fmString(n.frontmatter, 'root_cause'),
      verifiedFix: fmString(n.frontmatter, 'verified_fix'),
      excerpt: '',
    };
  }
  // BM25 over the vault with the signature tokens
  const hits = index.bm25.search(queryTokens(sig.text), {
    limit: 8,
    accept: (uid) => {
      const s = index.getSection(uid);
      if (!s || excluded.has(s.notePath) || s.notePath.startsWith('_cuckCoDe/Sessions/') || isGeneratedMemoryNote(s.notePath)) return false;
      const fm = index.notes.get(s.notePath)?.frontmatter;
      return !fm || !isModelProposal(fm);
    },
  });
  for (const h of hits) {
    const s = index.getSection(h.id);
    if (!s) continue;
    const have = new Set(tokenize(s.text));
    const covered = sig.tokens.filter((t) => have.has(t)).length;
    if (sig.tokens.length > 0 && covered / sig.tokens.length >= BM25_COVERAGE_THRESHOLD) {
      const note = index.notes.get(s.notePath);
      return {
        path: s.notePath,
        title: note?.title ?? s.notePath,
        heading: s.heading,
        kind: 'bm25',
        score: h.score,
        rootCause: '',
        verifiedFix: '',
        excerpt: s.text.replace(/\s+/g, ' ').trim().slice(0, 700),
      };
    }
  }
  return null;
}

/** Text prepended to the failing tool result (max ~400 tokens). */
export function formatErrorMatch(m: ErrorMatch): string {
  const where = m.heading ? `${m.path}#${m.heading}` : m.path;
  let body: string;
  if (m.rootCause || m.verifiedFix) {
    body = `Errore simile già risolto in ${where}: causa radice ${m.rootCause || 'n/d'}; fix verificato ${m.verifiedFix || 'n/d'}.`;
  } else {
    body = `Errore simile documentato in ${where}: ${m.excerpt}`;
  }
  const text = `[Memoria errori del vault] ${body}`;
  return text.length > MAX_MATCH_CHARS ? `${text.slice(0, MAX_MATCH_CHARS - 1)}…` : text;
}

const LEADING_CD_RE = /^\s*(?:cd(?:\s+\/d)?|Set-Location|Push-Location|sl|pushd)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:;|&&)\s*/i;
const OUTPUT_TAIL_RE =
  /\s*\|\s*(?:Select-Object|select|Select-String|sls|Out-String|Out-Host|Out-File|Out-Null|Tee-Object|Format-Table|Format-List|head|tail|findstr|more)\b(?:"[^"]*"|'[^']*'|[^|"'])*$/i;
const REDIRECT_TAIL_RE = /\s*(?:\d?>>?|\*>)\s*(?:&1|"[^"]*"|'[^']*'|[^\s;&|]+)\s*$/;
const EXIT_TAIL_RE = /\s*;\s*(?:echo\s+|exit\s+)?\$LASTEXITCODE\s*$/i;

/**
 * Removes a leading change of directory (`cd <dir>;`, `Set-Location "<dir>";`, `cd /d <dir> &&`): Qwen4 prefixes
 * almost every command with `cd <absolute workspace>;`.
 */
export function stripLeadingCd(command: string): string {
  let out = command;
  for (let i = 0; i < 3 && LEADING_CD_RE.test(out); i++) out = out.replace(LEADING_CD_RE, '');
  return out.trim() || command.trim();
}

/**
 * Normalized "form" of a command for failed -> fixed matching: case/whitespace insensitive, without a leading
 * `cd <dir>;` and without trailing output-only filters/redirections (`2>&1 | Select-Object -Last 40`, `> out.txt`,
 * `; $LASTEXITCODE`). Qwen4 re-ran `npm test` with a different filter each time, so a later green `npm test` never
 * cleared the earlier failures and the morning report listed fixed errors as unresolved.
 */
export function normalizeCommandForm(cmd: string): string {
  return commandCore(cmd).toLowerCase();
}

/** The command without a leading `cd <dir>;` and trailing output-only filters/redirections, original case kept. */
export function commandCore(cmd: string): string {
  const flat = cmd.replace(/\s+/g, ' ').trim();
  let c = stripLeadingCd(flat);
  for (let i = 0; i < 6; i++) {
    const next = c.replace(EXIT_TAIL_RE, '').replace(OUTPUT_TAIL_RE, '').replace(REDIRECT_TAIL_RE, '').trim();
    if (next === c) break;
    c = next;
  }
  return c || flat;
}

// Test / build / typecheck / lint runners of the stacks the agent works in (Node, Python, Rust, Go, .NET, Roblox, scripts).
const VERIFY_RE = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test|build|typecheck|type-check|lint|verify|check|e2e)\b`,
    String.raw`\b(?:npx|bunx|pnpm\s+exec)\s+(?:vitest|jest|tsc|eslint|playwright\s+test)\b`,
    String.raw`^(?:vitest|jest|tsc|eslint|pytest|mypy|ruff\s+check|selene)\b`,
    String.raw`\bnode\s+--test\b`,
    String.raw`\bpython3?(?:\.exe)?\s+-m\s+(?:pytest|unittest|mypy)\b`,
    String.raw`\b(?:cargo|go)\s+(?:test|build|check|clippy|vet)\b`,
    String.raw`\bdotnet(?:\.exe)?\s+(?:test|build)\b`,
    String.raw`\bmsbuild(?:\.exe)?\s`,
    String.raw`\brojo\s+build\b|\blune\s+run\s+test\b`,
    String.raw`\bbuild\.(?:ps1|bat|cmd|sh)\b`,
  ].join('|'),
  'i',
);

/** true for a command that checks the project (tests, build, typecheck, lint): what the project hub lists as "how to verify". */
export function isVerificationCommand(cmd: string): boolean {
  const core = commandCore(cmd);
  return core.length > 0 && core.length <= 200 && VERIFY_RE.test(core);
}

export interface FailureRecord {
  signature: ErrorSignature;
  command: string;
  form: string;
  output: string;
  ts: number;
  /** edits.length at the time of the failure */
  editsAtFailure: number;
}

export interface EditRecord {
  file: string;
  added: number;
  deleted: number;
}

export interface FixedEvent {
  signature: ErrorSignature;
  command: string;
  failureOutput: string;
  successOutput: string;
  edits: EditRecord[];
  ts: number;
}

/** Tracks failing commands and the edits made afterwards; reports when the same command later succeeds. */
export class FailureTracker {
  private failures = new Map<string, FailureRecord>();
  private edits: EditRecord[] = [];

  reset(): void {
    this.failures.clear();
    this.edits = [];
  }

  recordEdit(file: string, added = 0, deleted = 0): void {
    this.edits.push({ file, added, deleted });
  }

  recordFailure(command: string, output: string, ts = Date.now()): ErrorSignature | null {
    const signature = errorSignature(output);
    if (!signature) return null;
    const form = normalizeCommandForm(command);
    this.failures.set(form, { signature, command, form, output, ts, editsAtFailure: this.edits.length });
    return signature;
  }

  /** Call when a command exits 0: returns a FixedEvent when it failed before and edits happened in between. */
  recordSuccess(command: string, output: string, ts = Date.now()): FixedEvent | null {
    const form = normalizeCommandForm(command);
    const f = this.failures.get(form);
    if (!f) return null;
    const edits = this.edits.slice(f.editsAtFailure);
    if (edits.length === 0) return null;
    this.failures.delete(form);
    return { signature: f.signature, command: f.command, failureOutput: f.output, successOutput: output, edits, ts };
  }

  /** Signatures of commands still failing (for the error channel of the next turn). */
  unresolved(): FailureRecord[] {
    return [...this.failures.values()];
  }
}
