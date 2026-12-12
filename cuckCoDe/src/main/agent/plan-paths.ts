// Anti-hallucination check for /approve: file paths cited by a plan that do not exist in the project (pure; `exists` is injectable).
import fs from 'node:fs';
import path from 'node:path';

const MAX_MISSING = 20;

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'md', 'py', 'cs', 'css', 'scss', 'html', 'lua', 'luau', 'rs', 'go', 'java', 'kt',
  'yml', 'yaml', 'toml', 'ps1', 'sh', 'bat', 'c', 'h', 'cpp', 'hpp', 'sql',
]);

/** A line that announces a file to be created: the paths on it are expected not to exist yet. */
const CREATION_LINE_RE = /\b(?:nuov[oa]|crea|creare|creo|new|create|aggiungi il file|add file)\b/i;

/** Product / library names that look like `name.js` but are not files. */
const NOT_FILES = new Set(['node.js', 'vue.js', 'next.js', 'nuxt.js', 'three.js', 'express.js', 'react.js', 'd3.js', 'p5.js', 'chart.js', 'nest.js']);

/** Prose pairs written with a slash (`and/or`): not paths. */
const PROSE_PAIRS = new Set([
  'and/or', 'e/o', 'input/output', 'i/o', 'true/false', 'yes/no', 'si/no', 'on/off', 'client/server', 'read/write', 'lettura/scrittura',
  'ci/cd', 'tcp/ip', 'w/o', 'front/back', 'pass/fail', 'try/catch', 'start/stop', 'frontend/backend', 'enable/disable', 'get/set',
]);

const URL_RE = /:\/\/|^www\.|^mailto:|^[a-z0-9-]+\.(?:com|org|net|io|dev|it|app|ai|co)\//i;

function stripWrappers(raw: string): string {
  let t = raw.trim();
  const bold = /^(\*{1,2})([^*]+)\1$/.exec(t);
  if (bold) t = bold[2];
  for (let i = 0; i < 6; i++) {
    const before = t;
    t = t.replace(/^["'“”‘’(\[{<]+/, '').replace(/["'“”‘’)\]}>,;!?]+$/, '');
    t = t.replace(/:\d+(?::\d+)?$/, ''); // path:12 / path:12:5
    t = t.replace(/[.:]+$/, ''); // sentence punctuation after the path
    if (t === before) break;
  }
  return t;
}

function isCandidate(t: string): boolean {
  if (!t || t.length > 260) return false;
  if (/\s/.test(t) || /[*?{}<>$%|^~`=;]/.test(t) || t.includes('(') || t.includes(')')) return false; // spaces, globs, placeholders, code
  if (t.startsWith('-') || t.startsWith('@') || t.startsWith('#')) return false; // flags, npm scopes, anchors
  if (URL_RE.test(t)) return false;
  if (!/[a-z]/i.test(t) || /^[\d/\\.-]+$/.test(t)) return false; // dates, versions, fractions
  if (NOT_FILES.has(t.toLowerCase())) return false;
  const ext = /\.([a-z0-9]+)$/i.exec(t)?.[1].toLowerCase();
  const hasExt = ext !== undefined && CODE_EXTENSIONS.has(ext);
  const hasSep = t.includes('/') || t.includes('\\');
  if (!hasExt && !hasSep) return false;
  if (!hasExt && PROSE_PAIRS.has(t.toLowerCase())) return false;
  if (!hasExt && /^\/[^/\\]+$/.test(t)) return false; // `/plan`, `/approve`: slash commands, not paths
  return true;
}

/** Tokens of a line in order of appearance: each backtick span is one token, the text between spans is split on whitespace. */
function tokensOf(line: string): string[] {
  const out: string[] = [];
  line.split(/(`[^`\n]+`)/).forEach((part, i) => {
    if (i % 2 === 1) out.push(part.slice(1, -1));
    else out.push(...part.split(/\s+/));
  });
  return out;
}

/**
 * Paths cited by `planText` (backtick-quoted, or bare tokens with a separator / a code or config extension) that do not exist.
 * Relative paths resolve against `root`, absolute ones are checked as written. URLs, globs, flags, npm scopes and the paths on a
 * line that declares a creation are ignored. Deduplicated, in order of appearance, at most 20.
 */
export function findMissingPlanPaths(planText: string, root: string, exists: (p: string) => boolean = fs.existsSync): string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const line of planText.split(/\r?\n/)) {
    if (CREATION_LINE_RE.test(line)) continue;
    for (const raw of tokensOf(line)) {
      const t = stripWrappers(raw);
      if (!isCandidate(t) || seen.has(t)) continue;
      seen.add(t);
      const abs = path.isAbsolute(t) || /^[a-z]:[\\/]/i.test(t) ? t : path.resolve(root, t);
      let found: boolean;
      try {
        found = exists(abs);
      } catch {
        found = true; // an unreadable path is not proof of a hallucination
      }
      if (!found) {
        missing.push(t);
        if (missing.length >= MAX_MISSING) return missing;
      }
    }
  }
  return missing;
}
