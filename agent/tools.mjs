import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { c, printToolHeader, printToolFooter, printTodoList, printCompactDiff } from './ui.mjs';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  '.qwen4-sessions',
  'coverage',
]);

// I pattern sono applicati al comando normalizzato (senza backtick/^, spazi compressi, minuscolo).
const DANGEROUS_COMMAND_PATTERNS = [
  /\bformat(?:\.com)?\s+[a-z]:/,
  /\bformat-volume\b/,
  /\binitialize-disk\b/,
  /\bremove-partition\b/,
  /\bdiskpart\b/,
  /\bbcdedit\b/,
  /\bmkfs(?:\.\w+)?\b/,
  /\bcipher(?:\.exe)?\s+\/w/,
  /\bshutdown\b/,
  /\brestart-computer\b/,
  /\bstop-computer\b/,
  /\bremove-item\b.*(-recurse|-r)\b.*(\b[a-z]:\\|\$env:userprofile|\$home)/,
  /\brm\s+-rf\s+(\/|~|[a-z]:\\)/,
  /\bdel\s+\/f\s+\/s\s+\/q\s+[a-z]:\\/,
  /\breg\s+delete\b/,
  /\bclear-disk\b/,
  /\bvssadmin(?:\.exe)?\s+delete\b/,
  /\bshadowcopy\b.*\bdelete\b/,
  /\bset-executionpolicy\b/,
  /\bgit\b[^;&|]*\bpush\b[^;&|]*(?:\s--force|\s-f\b|\s-[a-z]*f[a-z]*\b|\s\+\S)/,
  /\bdd\s+if=/,
  /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:\s*&/,
  /%0\s*\|\s*%0/,
  /\b(?:curl|wget)\b[^;&]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/,
  // download + esecuzione dinamica (iwr|irm|Invoke-WebRequest|Invoke-RestMethod ... | iex)
  /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|net\.webclient)\b.*\b(?:iex|invoke-expression)\b/,
  // powershell -EncodedCommand (qualsiasi prefisso: -e, -ec, -enc, ...)
  /\b(?:powershell|pwsh)(?:\.exe)?\b.*?\s-(?:ec|e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?:[\s:]|$)/,
];

function normalizeCommand(command) {
  return String(command ?? '')
    .replace(/`/g, '')
    .replace(/\^/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'update_todo',
  'vault_search',
  'vault_read',
]);

export function getToolSchemas(readOnly = false) {
  const all = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Legge un file di testo nel workspace con numeri di riga. Usa start_line ed end_line per file lunghi.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Percorso relativo al workspace (o assoluto interno al workspace).' },
            start_line: { type: 'integer', description: 'Prima riga (1-based, opzionale).' },
            end_line: { type: 'integer', description: 'Ultima riga inclusa (opzionale).' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Crea un nuovo file o sovrascrive completamente un file nel workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Percorso del file nel workspace.' },
            content: { type: 'string', description: 'Contenuto completo del file.' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Modifica chirurgica di un file esistente sostituendo esattamente `target` con `replacement`. Preferiscilo a write_file su file già esistenti.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Percorso del file nel workspace.' },
            target: { type: 'string', description: 'Testo esatto da trovare (includi righe di contesto se serve unicità).' },
            replacement: { type: 'string', description: 'Testo sostitutivo.' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'Elenca file e cartelle nel workspace (ignora node_modules, .git, ecc.).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Cartella relativa al workspace (default ".").' },
            depth: { type: 'integer', description: 'Profondità massima 1-4 (default 2).' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: 'Cerca testo o regex nei file del workspace restituendo file:riga.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Testo o espressione regolare da cercare.' },
            path: { type: 'string', description: 'Sottocartella relativa in cui cercare (default ".").' },
          },
          required: ['pattern'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description:
          'Esegue un comando PowerShell nel workspace (es. test, build, git status, node, python). Evita comandi interattivi che attendono input.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Comando PowerShell da eseguire.' },
            timeout_sec: { type: 'integer', description: 'Timeout in secondi (default 60, max 300).' },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_todo',
        description: 'Aggiorna la checklist visibile dei passi del task o del /goal.',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed'] },
                },
                required: ['title', 'status'],
              },
            },
          },
          required: ['items'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'vault_search',
        description:
          'Cerca linee guida, pattern architetturali, regole Anti-Slop, sicurezza e soluzioni nel Vault Obsidian collegato.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Parole chiave da cercare nel Vault.' },
            area: {
              type: 'string',
              description: 'Area opzionale: web | codice | agenti | ai | sicurezza | giochi.',
            },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'vault_read',
        description: 'Legge una sezione di una nota Markdown del Vault Obsidian collegato.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Percorso relativo della nota dentro il Vault.' },
            start_line: { type: 'integer', description: 'Riga iniziale (1-based, default 1).' },
            end_line: { type: 'integer', description: 'Riga finale (default start_line + 120).' },
          },
          required: ['path'],
        },
      },
    },
  ];

  if (readOnly) {
    return all.filter((t) => READ_ONLY_TOOLS.has(t.function.name));
  }
  return all;
}

const IS_WIN = process.platform === 'win32';
const WIN_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function isInside(root, target) {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

// realpath del più profondo antenato esistente + coda non ancora esistente (anti symlink/junction).
function realpathDeepest(p, depth = 0) {
  const tail = [];
  let cur = p;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      // Un symlink pendente va seguito fino al target, altrimenti una scrittura potrebbe uscire dal workspace.
      try {
        if (depth < 32 && fs.lstatSync(cur).isSymbolicLink()) {
          const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
          const real = realpathDeepest(target, depth + 1);
          return tail.length ? path.join(real, ...tail.reverse()) : real;
        }
      } catch {
        /* non è un symlink / non esiste */
      }
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Risolve `targetPath` dentro `workspace` e garantisce che resti al suo interno (anche seguendo symlink/junction).
 * Con `{ write: true }` vieta inoltre qualsiasi scrittura dentro `.git/`.
 */
export function resolveWorkspacePath(workspace, targetPath, opts = {}) {
  const raw = targetPath || '.';
  if (typeof raw !== 'string') throw new Error('Percorso non valido.');
  if (raw.includes('\0')) throw new Error('Percorso non valido: contiene byte NUL.');
  if (/^[\\/]{2}/.test(raw)) throw new Error(`Percorsi UNC o device non consentiti: ${raw}`);

  const wsRoot = path.resolve(workspace);
  const candidate = path.resolve(wsRoot, raw);
  const outside = () => new Error(`Percorso fuori dal workspace bloccato per sicurezza: ${targetPath}`);
  if (!isInside(wsRoot, candidate)) throw outside();

  const rel = path.relative(wsRoot, candidate);
  const segments = rel === '' ? [] : rel.split(path.sep);
  if (IS_WIN) {
    for (const seg of segments) {
      if (WIN_DEVICE_RE.test(seg)) throw new Error(`Nome di dispositivo riservato non consentito: ${seg}`);
      if (seg.includes(':')) throw new Error(`Alternate data stream non consentiti: ${seg}`);
    }
  }

  const realRoot = realpathDeepest(wsRoot);
  const realTarget = realpathDeepest(candidate);
  if (!isInside(realRoot, realTarget)) throw outside();

  if (opts.write) {
    const realSegs = path.relative(realRoot, realTarget).split(path.sep);
    const isGitSeg = (s) => (IS_WIN ? s.toLowerCase() === '.git' : s === '.git');
    if (segments.some(isGitSeg) || realSegs.some(isGitSeg)) {
      throw new Error('Scrittura dentro .git/ vietata.');
    }
  }
  return candidate;
}

export function isDangerousCommand(command) {
  const normalized = normalizeCommand(command);
  return DANGEROUS_COMMAND_PATTERNS.some((rx) => rx.test(normalized));
}

// Cartelle di primo livello del Vault per area: nomi esatti e prefissi, confrontati in forma normalizzata.
const VAULT_AREAS = {
  web: { names: ['webexcellence', 'web', 'frontend', 'frontenddesign', 'webdesign'], prefixes: ['frontend', 'webdesign'] },
  codice: { names: ['programmazione', 'code', 'coding', 'programming', 'engineering', 'softwareengineering'], prefixes: [] },
  agenti: { names: ['agenticengineering', 'agents', 'aiagents', 'agentic'], prefixes: [] },
  ai: { names: ['aimachinelearning', 'ai', 'ml', 'machinelearning'], prefixes: [] },
  sicurezza: { names: ['cybersecurity', 'security', 'sicurezza'], prefixes: [] },
  giochi: { names: ['sviluppogiochi', 'games', 'gamedev', 'gamedevelopment'], prefixes: [] },
};

const normalizeFolderName = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

function findAreaDirs(vaultRoot, area) {
  let entries;
  try {
    entries = fs.readdirSync(vaultRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .filter((e) => {
      const n = normalizeFolderName(e.name);
      return area.names.includes(n) || area.prefixes.some((p) => n.startsWith(p));
    })
    .map((e) => path.join(vaultRoot, e.name));
}

function checkVaultRoot(vaultRoot) {
  if (!vaultRoot) {
    return { footer: 'nessun vault', output: 'Nessun vault configurato (imposta QWEN4_VAULT o usa --vault / /vault <percorso>).' };
  }
  if (!fs.existsSync(vaultRoot)) {
    return { footer: 'vault non trovato', output: `Vault Obsidian non trovato in: ${vaultRoot}` };
  }
  return null;
}

function truncateMiddle(text, maxChars) {
  if (!text || text.length <= maxChars) return text || '';
  const half = Math.floor(maxChars / 2) - 40;
  return `${text.slice(0, half)}\n\n... [troncati ${text.length - maxChars} caratteri] ...\n\n${text.slice(-half)}`;
}

function walkDir(dir, baseDir, depth, maxDepth, out, limit = 250) {
  if (depth > maxDepth || out.length >= limit) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) break;
    if (IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (e.isDirectory()) {
      out.push(`${'  '.repeat(depth)}📁 ${rel}/`);
      walkDir(full, baseDir, depth + 1, maxDepth, out, limit);
    } else {
      let sizeStr = '';
      try {
        const st = fs.statSync(full);
        sizeStr = st.size > 1024 ? ` (${(st.size / 1024).toFixed(1)} KB)` : ` (${st.size} B)`;
      } catch {}
      out.push(`${'  '.repeat(depth)}📄 ${rel}${sizeStr}`);
    }
  }
}

function searchRecursive(dir, baseDir, regex, matches, maxMatches = 80) {
  if (matches.length >= maxMatches) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (matches.length >= maxMatches) break;
    if (IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      searchRecursive(full, baseDir, regex, matches, maxMatches);
    } else {
      try {
        const st = fs.statSync(full);
        if (st.size > 512 * 1024) continue;
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) continue; // binary
        const text = buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        const rel = path.relative(baseDir, full).replace(/\\/g, '/');
        for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
          if (regex.test(lines[i])) {
            matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
          }
          regex.lastIndex = 0;
        }
      } catch {}
    }
  }
}

function execPowerShell(command, cwd, timeoutSec, signal) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      cwd,
      windowsHide: true,
      signal,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {}
    }, Math.min(300, Math.max(5, timeoutSec || 60)) * 1000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

export async function executeTool(name, args, ctx) {
  const { workspace, config, readOnly, confirmAction, onTodoUpdate, silent } = ctx;

  if (readOnly && !READ_ONLY_TOOLS.has(name)) {
    return {
      ok: false,
      output: `Tool "${name}" non consentito in modalità sola lettura (${ctx.mode}). Usa solo read_file, list_dir, search_files o update_todo.`,
    };
  }

  try {
    if (name === 'read_file') {
      const full = resolveWorkspacePath(workspace, args.path);
      if (!silent) printToolHeader(name, args.path);
      if (!fs.existsSync(full)) {
        if (!silent) printToolFooter(false, 'file non trovato');
        return { ok: false, output: `Errore: file non trovato: ${args.path}` };
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        if (!silent) printToolFooter(false, 'è una cartella');
        return { ok: false, output: `Errore: ${args.path} è una cartella, usa list_dir.` };
      }
      const raw = fs.readFileSync(full, 'utf8');
      const allLines = raw.split(/\r?\n/);
      const start = Math.max(1, Number(args.start_line || 1));
      const end = Math.min(allLines.length, Number(args.end_line || start + config.maxReadLines - 1));
      const slice = allLines.slice(start - 1, end);
      const numbered = slice.map((line, i) => `${start + i}: ${line}`).join('\n');
      const out = truncateMiddle(numbered, config.maxReadBytes);
      const header = `File: ${args.path} (righe ${start}-${end} di ${allLines.length})\n`;
      if (!silent) printToolFooter(true, `${end - start + 1}/${allLines.length} righe`);
      return { ok: true, output: header + out };
    }

    if (name === 'list_dir') {
      const full = resolveWorkspacePath(workspace, args.path || '.');
      const depth = Math.min(4, Math.max(1, Number(args.depth || 2)));
      if (!silent) printToolHeader(name, `${args.path || '.'} (depth ${depth})`);
      const out = [];
      walkDir(full, full, 0, depth, out);
      if (!silent) printToolFooter(true, `${out.length} voci`);
      return { ok: true, output: out.length ? out.join('\n') : '(cartella vuota)' };
    }

    if (name === 'search_files') {
      const full = resolveWorkspacePath(workspace, args.path || '.');
      if (!silent) printToolHeader(name, `"${args.pattern}" in ${args.path || '.'}`);
      let regex;
      try {
        regex = new RegExp(args.pattern, 'i');
      } catch {
        const escaped = String(args.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regex = new RegExp(escaped, 'i');
      }
      const matches = [];
      searchRecursive(full, full, regex, matches);
      if (!silent) printToolFooter(true, `${matches.length} risultati`);
      return { ok: true, output: matches.length ? matches.join('\n') : 'Nessun risultato trovato.' };
    }

    if (name === 'write_file') {
      const full = resolveWorkspacePath(workspace, args.path, { write: true });
      const content = String(args.content ?? '');
      const existed = fs.existsSync(full);
      const lineCount = content.split(/\r?\n/).length;
      if (!silent) printToolHeader(name, `${args.path} (${existed ? 'sovrascrivi' : 'nuovo'}, ${lineCount} righe)`);

      if (confirmAction) {
        const approved = await confirmAction(`Scrivere ${args.path} (${lineCount} righe)?`);
        if (!approved) {
          if (!silent) printToolFooter(false, 'annullato dall’utente');
          return { ok: false, output: 'Operazione annullata dall’utente.' };
        }
      }

      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      if (!silent) printToolFooter(true, `${content.length} byte scritti`);
      return { ok: true, output: `File scritto correttamente: ${args.path} (${lineCount} righe, ${content.length} byte).` };
    }

    if (name === 'edit_file') {
      const full = resolveWorkspacePath(workspace, args.path, { write: true });
      if (!silent) printToolHeader(name, args.path);
      if (!fs.existsSync(full)) {
        if (!silent) printToolFooter(false, 'file non trovato');
        return { ok: false, output: `Errore: file non trovato: ${args.path}` };
      }
      const content = fs.readFileSync(full, 'utf8');
      const target = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      if (!target) {
        if (!silent) printToolFooter(false, 'target vuoto');
        return { ok: false, output: 'Errore: target vuoto.' };
      }
      const occurrences = content.split(target).length - 1;
      if (occurrences === 0) {
        if (!silent) printToolFooter(false, 'target non trovato');
        return {
          ok: false,
          output: `Errore: target non trovato in ${args.path}. Rileggi il file con read_file e usa il testo esatto.`,
        };
      }
      if (occurrences > 1) {
        if (!silent) printToolFooter(false, `target ambiguo (${occurrences} occorrenze)`);
        return {
          ok: false,
          output: `Errore: target trovato ${occurrences} volte in ${args.path}. Includi più righe di contesto per renderlo univoco.`,
        };
      }
      if (!silent) printCompactDiff(target, replacement);
      if (confirmAction) {
        const approved = await confirmAction(`Applicare modifica a ${args.path}?`);
        if (!approved) {
          if (!silent) printToolFooter(false, 'annullato dall’utente');
          return { ok: false, output: 'Modifica annullata dall’utente.' };
        }
      }
      const updated = content.replace(target, () => replacement);
      fs.writeFileSync(full, updated, 'utf8');
      if (!silent) printToolFooter(true, 'modifica applicata');
      return { ok: true, output: `Modifica applicata con successo a ${args.path}.` };
    }

    if (name === 'run_command') {
      const command = String(args.command || '').trim();
      if (!silent) printToolHeader(name, command);
      if (!command) {
        if (!silent) printToolFooter(false, 'comando vuoto');
        return { ok: false, output: 'Errore: comando vuoto.' };
      }
      if (isDangerousCommand(command)) {
        if (!silent) printToolFooter(false, 'bloccato dal filtro sicurezza');
        return {
          ok: false,
          output: `Comando bloccato per sicurezza (pattern distruttivo rilevato): ${command}`,
        };
      }
      if (confirmAction) {
        const approved = await confirmAction(`Eseguire comando PowerShell?\n   ${c.yellow(command)}`);
        if (!approved) {
          if (!silent) printToolFooter(false, 'annullato dall’utente');
          return { ok: false, output: 'Esecuzione comando annullata dall’utente.' };
        }
      }
      const res = await execPowerShell(command, workspace, args.timeout_sec || config.commandTimeoutSec, ctx.signal);
      const combined = [
        `ExitCode: ${res.exitCode}${res.timedOut ? ' (TIMEOUT)' : ''}`,
        res.stdout ? `STDOUT:\n${res.stdout.trimEnd()}` : '',
        res.stderr ? `STDERR:\n${res.stderr.trimEnd()}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const truncated = truncateMiddle(combined, config.maxToolOutputChars);
      const ok = res.exitCode === 0 && !res.timedOut;
      if (!silent) {
        const firstLine = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
        printToolFooter(ok, `exit ${res.exitCode}${firstLine ? ` · ${firstLine.slice(0, 70)}` : ''}`);
      }
      return { ok, output: truncated };
    }

    if (name === 'update_todo') {
      const items = Array.isArray(args.items) ? args.items : [];
      if (onTodoUpdate) onTodoUpdate(items);
      if (!silent) printTodoList(items);
      return { ok: true, output: `Checklist aggiornata (${items.length} voci).` };
    }

    if (name === 'vault_search') {
      const vaultRoot = config.vaultPath;
      if (!silent) printToolHeader(name, `"${args.query}"${args.area ? ` (${args.area})` : ''}`);
      const vaultProblem = checkVaultRoot(vaultRoot);
      if (vaultProblem) {
        if (!silent) printToolFooter(false, vaultProblem.footer);
        return { ok: false, output: vaultProblem.output };
      }
      const query = String(args.query || '').trim();
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const areaKey = String(args.area || '').toLowerCase();
      const rootsToScan = VAULT_AREAS[areaKey] ? findAreaDirs(vaultRoot, VAULT_AREAS[areaKey]) : [vaultRoot];

      const scored = [];
      const scanVault = (dir) => {
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            scanVault(full);
          } else if (e.name.endsWith('.md')) {
            try {
              const rel = path.relative(vaultRoot, full).replace(/\\/g, '/');
              const content = fs.readFileSync(full, 'utf8');
              const lower = content.toLowerCase();
              const titleLower = rel.toLowerCase();
              let score = 0;
              let firstLine = 1;
              for (const t of terms) {
                if (titleLower.includes(t)) score += 6;
                const idx = lower.indexOf(t);
                if (idx !== -1) {
                  score += 2;
                  if (firstLine === 1) {
                    firstLine = content.slice(0, idx).split(/\r?\n/).length;
                  }
                }
              }
              if (score > 0) {
                const lines = content.split(/\r?\n/);
                const snippet = lines.slice(Math.max(0, firstLine - 1), firstLine + 2).join(' ').slice(0, 180);
                scored.push({ rel, score, firstLine, snippet });
              }
            } catch {}
          }
        }
      };
      for (const r of rootsToScan) scanVault(r);
      scored.sort((a, b) => b.score - a.score);
      const top = scored.slice(0, 10);
      if (!silent) printToolFooter(true, `${top.length} note trovate`);
      if (top.length === 0) return { ok: true, output: 'Nessuna nota pertinente trovata nel Vault.' };
      return {
        ok: true,
        output: top.map((m) => `- ${m.rel} (riga ${m.firstLine}): ${m.snippet}`).join('\n'),
      };
    }

    if (name === 'vault_read') {
      const vaultRoot = config.vaultPath;
      if (!silent) printToolHeader(name, args.path);
      const vaultProblem = checkVaultRoot(vaultRoot);
      if (vaultProblem) {
        if (!silent) printToolFooter(false, vaultProblem.footer);
        return { ok: false, output: vaultProblem.output };
      }
      const full = resolveWorkspacePath(vaultRoot, args.path);
      if (!fs.existsSync(full)) {
        if (!silent) printToolFooter(false, 'nota non trovata');
        return { ok: false, output: `Nota non trovata nel Vault: ${args.path}` };
      }
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      const start = Math.max(1, Number(args.start_line || 1));
      const end = Math.min(lines.length, Number(args.end_line || start + 120));
      const out = lines
        .slice(start - 1, end)
        .map((l, i) => `${start + i}: ${l}`)
        .join('\n');
      if (!silent) printToolFooter(true, `${end - start + 1}/${lines.length} righe`);
      return { ok: true, output: `Vault: ${args.path} (righe ${start}-${end} di ${lines.length})\n` + truncateMiddle(out, 12000) };
    }

    return { ok: false, output: `Tool sconosciuto: ${name}` };
  } catch (err) {
    if (!silent) printToolFooter(false, err.message);
    return { ok: false, output: `Errore tool ${name}: ${err.message}` };
  }
}
