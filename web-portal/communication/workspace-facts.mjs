// Fatti deterministici sul workspace per il contesto del Parlante (mai il percorso completo, nessun file segreto).
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './secret-filter.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release', '.next', '__pycache__', '.venv']);
const MAX_ENTRIES = 60;
const MAX_WALK_FILES = 2000;
const MAX_WALK_DEPTH = 3;
const LANGUAGES = {
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript', '.ts': 'TypeScript', '.tsx': 'TypeScript',
  '.py': 'Python', '.cs': 'C#', '.java': 'Java', '.kt': 'Kotlin', '.go': 'Go', '.rs': 'Rust', '.c': 'C', '.h': 'C/C++', '.cpp': 'C++',
  '.hpp': 'C++', '.lua': 'Lua', '.luau': 'Luau', '.html': 'HTML', '.css': 'CSS', '.json': 'JSON', '.md': 'Markdown', '.ps1': 'PowerShell',
  '.sh': 'Shell', '.bat': 'Batch', '.cmd': 'Batch', '.rb': 'Ruby', '.php': 'PHP', '.swift': 'Swift',
};

export function isSecretLikeName(name) {
  const n = String(name).toLowerCase();
  return (
    n.startsWith('.env') || n.endsWith('.pem') || n.endsWith('.key') || n.endsWith('.pfx') || n.endsWith('.p12') ||
    n.startsWith('id_rsa') || n.startsWith('credentials') || n.startsWith('secrets')
  );
}

function skipEntry(dirent) {
  return dirent.name.startsWith('.') || SKIP_DIRS.has(dirent.name) || isSecretLikeName(dirent.name);
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readHead(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function countLanguages(root) {
  const counts = new Map();
  let files = 0;
  const walk = (dir, depth) => {
    for (const d of safeReaddir(dir)) {
      if (files >= MAX_WALK_FILES) return;
      if (d.isSymbolicLink() || skipEntry(d)) continue;
      if (d.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) walk(path.join(dir, d.name), depth + 1);
      } else if (d.isFile()) {
        files += 1;
        const lang = LANGUAGES[path.extname(d.name).toLowerCase()];
        if (lang) counts.set(lang, (counts.get(lang) || 0) + 1);
      }
    }
  };
  walk(root, 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
}

export function collectWorkspaceFacts(dir, { maxChars = 3000, homeDir } = {}) {
  const root = path.resolve(String(dir || '.'));
  const lines = [`Workspace: ${path.basename(root) || 'workspace'}`];

  const entries = safeReaddir(root)
    .filter((d) => !d.isSymbolicLink() && !skipEntry(d))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const shown = entries.slice(0, MAX_ENTRIES).map((d) => `${d.name.slice(0, 80)}${d.isDirectory() ? '/' : ''}`);
  lines.push(shown.length ? `Contenuto principale: ${shown.join(', ')}${entries.length > MAX_ENTRIES ? ` (+${entries.length - MAX_ENTRIES})` : ''}` : 'Contenuto principale: (vuoto)');

  const pkgText = readHead(path.join(root, 'package.json'), 200 * 1024);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      const names = (obj) => Object.keys(obj && typeof obj === 'object' ? obj : {}).slice(0, 30).join(', ');
      lines.push(
        `package.json: nome=${String(pkg.name ?? '?').slice(0, 80)}, versione=${String(pkg.version ?? '?').slice(0, 30)}, type=${String(pkg.type ?? 'commonjs').slice(0, 20)}` +
          `; script: ${names(pkg.scripts) || '-'}; dipendenze: ${names({ ...pkg.dependencies, ...pkg.devDependencies }) || '-'}`
      );
    } catch {
      lines.push('package.json: presente ma non leggibile');
    }
  }

  const readme = readHead(path.join(root, 'README.md'), 8192);
  if (readme) {
    const head = readme.split(/\r?\n/).slice(0, 25).map((l) => l.slice(0, 200)).join('\n').trim();
    if (head) lines.push(`README.md (prime righe):\n${head}`);
  }

  const langs = countLanguages(root);
  if (langs.length) lines.push(`Linguaggi (file): ${langs.map(([name, n]) => `${name} ${n}`).join(', ')}`);

  const redacted = redactSecrets(lines.join('\n'), homeDir ? { homeDir } : undefined).text;
  return redacted.length > maxChars ? `${redacted.slice(0, Math.max(0, maxChars - 1))}…` : redacted;
}
