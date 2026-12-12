// Syntax-only diagnostics for files written by the agent. Never executes user code (no electron imports).
import { spawn } from 'node:child_process';
import path from 'node:path';

export type SyntaxSeverity = 'error' | 'warning';
export interface SyntaxIssue {
  line: number | null;
  column: number | null;
  message: string;
  severity: SyntaxSeverity;
}
export type DiagnosticsStatus = 'ok' | 'errors' | 'warnings' | 'skipped';
export interface DiagnosticsResult {
  status: DiagnosticsStatus;
  checker: string;
  issues: SyntaxIssue[];
  note?: string;
  durationMs: number;
}
export interface DiagnosticsOptions {
  /** Per external process, default 3000. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Default process.execPath (run with ELECTRON_RUN_AS_NODE=1). */
  nodePath?: string;
  /** Default 'powershell.exe'. */
  powershellPath?: string;
  /** Default [['python'], ['py','-3']]; [] disables python. */
  pythonCandidates?: ReadonlyArray<readonly string[]>;
}
export type DiagnosticsLanguage = 'powershell' | 'batch' | 'json' | 'javascript' | 'python' | 'typescript';

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_LISTED = 10;
const DEFAULT_TIMEOUT_MS = 3000;
const TS_SKIP_NOTE = 'TypeScript: verifica con il typecheck del progetto';

// ------------------------------------------------------------------ language
export function diagnosticsLanguage(filePath: string): DiagnosticsLanguage | null {
  const base = path.basename(filePath).toLowerCase();
  if (base === '.babelrc') return 'json';
  switch (path.extname(base)) {
    case '.ps1':
    case '.psm1':
      return 'powershell';
    case '.bat':
    case '.cmd':
      return 'batch';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.py':
      return 'python';
    case '.ts':
    case '.mts':
    case '.cts':
    case '.tsx':
      return 'typescript';
    default:
      return null;
  }
}

function isJsonc(absPath: string): boolean {
  const base = path.basename(absPath).toLowerCase();
  if (/^(?:tsconfig|jsconfig).*\.json$/.test(base)) return true;
  if (base === '.eslintrc.json' || base === '.babelrc' || base.endsWith('.jsonc')) return true;
  return absPath.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.vscode');
}

// ------------------------------------------------------------------ batch
const CMD_WHITELIST = new Set([
  'exit', 'goto', 'call', 'set', 'echo', 'pause', 'cls', 'del', 'copy', 'move', 'md', 'mkdir', 'rd', 'cd', 'pushd',
  'popd', 'start', 'if', 'for', 'type', 'ren', 'timeout', 'endlocal', 'setlocal', 'title', 'color', 'rem', 'find',
  'findstr', 'more', 'sort', 'clip', 'choice',
]);

function plausibleCommand(word: string): boolean {
  const w = word.toLowerCase();
  if (CMD_WHITELIST.has(w)) return true;
  if (/\.(?:exe|bat|cmd)$/.test(w)) return true;
  // variable expansions, paths and relative invocations are assumed to be commands
  return /^[%@:(.]/.test(w) || /[\\/%]/.test(w);
}

const BOUNDARY = ' \t&|(@';
const WORD_RE = /(?:echo|goto|call)(?!\w)/iy;
const LABEL_REF_RE = /[ \t]*:?([^\s&|<>()]*)/y;
const CALL_REF_RE = /[ \t]+:([^\s&|<>()]*)/y;
const VAR_RE = /%[^%\s"]*%/y;

export function checkBatchScript(content: string): SyntaxIssue[] {
  const issues: SyntaxIssue[] = [];
  const err = (line: number, column: number | null, message: string) =>
    issues.push({ line, column, message, severity: 'error' });
  const warn = (line: number, column: number | null, message: string) =>
    issues.push({ line, column, message, severity: 'warning' });

  if (content.charCodeAt(0) === 0xfeff) {
    err(1, 1, 'BOM UTF-8 all’inizio del file: cmd.exe lo interpreta come comando. Salva senza BOM.');
  }
  const lines = content.split('\n');
  const bareLf = lines.findIndex((l, i) => i < lines.length - 1 && !l.endsWith('\r'));
  if (bareLf >= 0) {
    err(bareLf + 1, null, 'Fine riga LF senza CR: goto/call :etichetta non funzionano. Usa CRLF.');
  }

  const labels = new Set<string>();
  const refs: Array<{ name: string; line: number; col: number }> = [];
  const open: number[] = [];

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const text = raw.replace(/\r$/, '');
    const trimmed = text.trim();
    if (trimmed === '' || trimmed.startsWith('::')) return;
    if (/^@?rem(?:\s|$)/i.test(trimmed)) return;
    const lab = /^\s*:([^\s:][^\s]*)/.exec(text);
    if (lab) {
      labels.add(lab[1].toLowerCase());
      return;
    }

    let inQuote = false;
    let echo = false;
    let sawOpen = false;
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '^') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuote = !inQuote;
        i++;
        continue;
      }
      if (inQuote) {
        i++;
        continue;
      }
      if (ch === '%') {
        VAR_RE.lastIndex = i;
        const m = VAR_RE.exec(text);
        if (m) {
          i += m[0].length;
          continue;
        }
      }
      if (echo) {
        const prev = i > 0 ? text[i - 1] : '';
        if (ch === '<') {
          err(lineNo, i + 1, 'Reindirezione `<` non escapata nel testo di echo: usa ^< (o racchiudi il testo tra virgolette).');
        } else if (ch === '>') {
          if (prev === '-' || prev === '=') {
            err(lineNo, i + 1, `Freccia \`${prev}>\` nel testo di echo: il \`>\` crea un file. Usa ^> (o virgolette).`);
          }
        } else if (ch === '|' || ch === '&') {
          if (prev === '>' || prev === '<') {
            i++;
            continue;
          }
          let j = i + 1;
          if (text[j] === ch) j++;
          const next = /^\s*([^\s&|<>()]+)/.exec(text.slice(j));
          if (next && !plausibleCommand(next[1])) {
            warn(lineNo, i + 1, `\`${ch}\` nel testo di echo avvia un altro comando ("${next[1]}"): usa ^${ch} se è testo.`);
          }
          echo = false;
          sawOpen = false;
          i = j;
          continue;
        } else if (ch === '(') {
          sawOpen = true;
        } else if (ch === ')' && open.length > 0) {
          if (sawOpen) {
            err(lineNo, i + 1, '`)` chiude il blocco in anticipo: usa ^) nel testo di echo dentro un blocco.');
          } else {
            open.pop();
            echo = false;
          }
        }
        i++;
        continue;
      }
      if (ch === '(') {
        open.push(lineNo);
        i++;
        continue;
      }
      if (ch === ')') {
        if (open.length > 0) open.pop();
        else err(lineNo, i + 1, '`)` senza `(` corrispondente.');
        i++;
        continue;
      }
      if (/[A-Za-z]/.test(ch) && (i === 0 || BOUNDARY.includes(text[i - 1]))) {
        WORD_RE.lastIndex = i;
        const w = WORD_RE.exec(text);
        if (w) {
          const word = w[0].toLowerCase();
          i += w[0].length;
          if (word === 'echo') {
            echo = true;
            sawOpen = false;
          } else {
            const re = word === 'goto' ? LABEL_REF_RE : CALL_REF_RE;
            re.lastIndex = i;
            const m = re.exec(text);
            if (m) {
              const name = m[1].toLowerCase();
              if (name && name !== 'eof' && !/[%!]/.test(name)) refs.push({ name, line: lineNo, col: i + 1 });
            }
          }
          continue;
        }
        // skip the rest of an ordinary word so inner letters are not treated as boundaries
        while (i < text.length && /\w/.test(text[i])) i++;
        continue;
      }
      i++;
    }
  });

  for (const r of refs) {
    if (!labels.has(r.name)) err(r.line, null, `Etichetta :${r.name} non definita (goto/call).`);
  }
  for (const l of open) err(l, null, 'Blocco `(` mai chiuso: manca `)`.');
  issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return issues;
}

// ------------------------------------------------------------------ json
function stripJsonc(src: string): string {
  const out = src.split('');
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"' && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') out[i++] = ' ';
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (; i < stop; i++) if (src[i] !== '\n' && src[i] !== '\r') out[i] = ' ';
    } else {
      i++;
    }
  }
  const cleaned = out.join('');
  const res = cleaned.split('');
  i = 0;
  while (i < n) {
    const c = cleaned[i];
    if (c === '"') {
      i++;
      while (i < n && cleaned[i] !== '"' && cleaned[i] !== '\n') i += cleaned[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(cleaned[j])) j++;
      if (cleaned[j] === ']' || cleaned[j] === '}') res[i] = ' ';
      i++;
    } else {
      i++;
    }
  }
  return res.join('');
}

function lineColAt(text: string, pos: number): { line: number; column: number } {
  const p = Math.max(0, Math.min(pos, text.length));
  const before = text.slice(0, p);
  const line = before.split('\n').length;
  return { line, column: p - (before.lastIndexOf('\n') + 1) + 1 };
}

export function checkJsonText(content: string, opts: { jsonc?: boolean } = {}): SyntaxIssue[] {
  let text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  if (text.trim() === '') {
    return [{ line: 1, column: 1, message: 'File JSON vuoto.', severity: 'error' }];
  }
  if (opts.jsonc) text = stripJsonc(text);
  try {
    JSON.parse(text);
    return [];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    let line: number | null = null;
    let column: number | null = null;
    const lc = /line (\d+) column (\d+)/i.exec(msg);
    const pos = /position (\d+)/i.exec(msg);
    if (lc) {
      line = Number(lc[1]);
      column = Number(lc[2]);
    } else if (pos) {
      ({ line, column } = lineColAt(text, Number(pos[1])));
    } else if (/is not valid JSON/.test(msg)) {
      // V8 snippet form: Unexpected token 'X', ..."context" is not valid JSON (error is ~10 chars into a '...' snippet)
      const snip = /(\.\.\.)?"([\s\S]*?)"(?:\.\.\.)? is not valid JSON/.exec(msg);
      const tok = /Unexpected token '([\s\S]*?)'/.exec(msg);
      const at = snip ? text.indexOf(snip[2]) : -1;
      if (snip && at >= 0) {
        const off = snip[1] ? 10 : tok ? Math.max(0, snip[2].indexOf(tok[1])) : 0;
        ({ line, column } = lineColAt(text, at + off));
      }
    } else if (/end of json/i.test(msg)) {
      ({ line, column } = lineColAt(text.replace(/\s+$/, ''), text.length));
    }
    return [{ line, column, message: msg, severity: 'error' }];
  }
}

// ------------------------------------------------------------------ process runner
interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
  aborted: boolean;
}

function runProc(
  cmd: string,
  args: string[],
  o: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<ProcResult> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    let out = Buffer.alloc(0);
    let errb = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (r: Partial<ProcResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({
        code: null,
        stdout: out.toString('utf8'),
        stderr: errb.toString('utf8'),
        timedOut,
        aborted,
        ...r,
      });
    };
    const kill = () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    try {
      child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: o.env ?? process.env });
    } catch (e) {
      finish({ spawnError: (e as NodeJS.ErrnoException).code ?? String(e) });
      return;
    }
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < MAX_OUTPUT_BYTES) out = Buffer.concat([out, d]).subarray(0, MAX_OUTPUT_BYTES);
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (errb.length < MAX_OUTPUT_BYTES) errb = Buffer.concat([errb, d]).subarray(0, MAX_OUTPUT_BYTES);
    });
    child.on('error', (e: NodeJS.ErrnoException) => finish({ spawnError: e.code ?? e.message }));
    child.on('close', (code) => finish({ code }));
  });
}

// ------------------------------------------------------------------ result helpers
function build(checker: string, issues: SyntaxIssue[], started: number, note?: string): DiagnosticsResult {
  const status: DiagnosticsStatus = issues.some((i) => i.severity === 'error')
    ? 'errors'
    : issues.length > 0
      ? 'warnings'
      : 'ok';
  return { status, checker, issues, ...(note ? { note } : {}), durationMs: Date.now() - started };
}

function skipped(checker: string, note: string, started: number): DiagnosticsResult {
  return { status: 'skipped', checker, issues: [], note, durationMs: Date.now() - started };
}

function interrupted(p: ProcResult, checker: string, started: number): DiagnosticsResult | null {
  if (p.aborted) return skipped(checker, 'interrotto', started);
  if (p.timedOut) return skipped(checker, 'timeout', started);
  return null;
}

// ------------------------------------------------------------------ powershell
const PS_SCRIPT =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t=$null; $e=$null; " +
  '$c=[IO.File]::ReadAllText($env:CUCK_DIAG_FILE,[Text.Encoding]::UTF8); ' +
  '[void][System.Management.Automation.Language.Parser]::ParseInput($c,[ref]$t,[ref]$e); ' +
  "foreach($x in $e){ '{0}|{1}|{2}' -f $x.Extent.StartLineNumber,$x.Extent.StartColumnNumber,($x.Message -replace '\\r?\\n',' ') }";

async function checkPowerShell(absPath: string, o: DiagnosticsOptions, started: number): Promise<DiagnosticsResult> {
  const checker = 'powershell-parser';
  const p = await runProc(
    o.powershellPath ?? 'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
    { timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: o.signal, env: { ...process.env, CUCK_DIAG_FILE: absPath } },
  );
  const stop = interrupted(p, checker, started);
  if (stop) return stop;
  if (p.spawnError) return skipped(checker, 'PowerShell non disponibile', started);
  const issues: SyntaxIssue[] = [];
  for (const l of p.stdout.split(/\r?\n/)) {
    const m = /^(\d+)\|(\d+)\|(.*)$/.exec(l);
    if (m) issues.push({ line: Number(m[1]), column: Number(m[2]), message: m[3].trim(), severity: 'error' });
  }
  if (issues.length === 0 && p.code !== 0) return skipped(checker, 'parser PowerShell non riuscito', started);
  return build(checker, issues, started);
}

// ------------------------------------------------------------------ javascript
const JSX_HINTS = [/return\s*\(?\s*<[A-Za-z>]/, /=>\s*\(?\s*<[A-Za-z>]/, /^\s*\/\/\s*@flow\b/m, /<\/[A-Za-z][\w.]*>/, /\/>\s*[);,]/];

async function checkJavaScript(absPath: string, content: string, o: DiagnosticsOptions, started: number): Promise<DiagnosticsResult> {
  const checker = 'node --check';
  // Decided before running node: its verdict on JSX/Flow differs between versions (Node 22 exits 0 on JSX, newer
  // versions report a SyntaxError), so neither "ok" nor an error from node is trustworthy for such files.
  if (JSX_HINTS.some((r) => r.test(content))) return skipped(checker, 'JSX/Flow: controllo saltato', started);
  const p = await runProc(o.nodePath ?? process.execPath, ['--check', absPath], {
    timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: o.signal,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const stop = interrupted(p, checker, started);
  if (stop) return stop;
  if (p.spawnError) return skipped(checker, 'node non disponibile', started);
  if (p.code === 0) return build(checker, [], started);
  const msg = /^SyntaxError: (.*)$/m.exec(p.stderr);
  if (!msg) return skipped(checker, 'controllo node non riuscito', started);
  const ln = /^.*:(\d+)\s*$/m.exec(p.stderr);
  let column: number | null = null;
  const errLines = p.stderr.split(/\r?\n/);
  const caretLine = errLines.find((l) => /^\s*\^+\s*$/.test(l));
  if (caretLine) column = caretLine.indexOf('^') + 1;
  return build(checker, [{ line: ln ? Number(ln[1]) : null, column, message: msg[1].trim(), severity: 'error' }], started);
}

// ------------------------------------------------------------------ python
const PY_SCRIPT =
  'import sys,ast\n' +
  'p=sys.argv[1]\n' +
  'try:\n' +
  '    ast.parse(open(p,"rb").read(),p)\n' +
  'except SyntaxError as e:\n' +
  '    print("%s|%s|%s" % (e.lineno,e.offset,(e.msg or "SyntaxError").replace("\\n"," ")))\n' +
  '    sys.exit(1)\n';

const pythonAvailability = new Map<string, boolean>();

export function resetDiagnosticsCacheForTests(): void {
  pythonAvailability.clear();
}

async function checkPython(absPath: string, o: DiagnosticsOptions, started: number): Promise<DiagnosticsResult> {
  const checker = 'python-ast';
  const candidates = o.pythonCandidates ?? [['python'], ['py', '-3']];
  for (const cand of candidates) {
    if (cand.length === 0) continue;
    const key = cand.join(' ');
    if (pythonAvailability.get(key) === false) continue;
    const p = await runProc(cand[0], [...cand.slice(1), '-c', PY_SCRIPT, absPath], {
      timeoutMs: o.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: o.signal,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    });
    const stop = interrupted(p, checker, started);
    if (stop) return stop;
    const storeAlias = /microsoft store|was not found/i.test(p.stdout + p.stderr);
    if (p.spawnError || p.code === 9009 || storeAlias) {
      pythonAvailability.set(key, false);
      continue;
    }
    pythonAvailability.set(key, true);
    if (p.code === 0) return build(checker, [], started);
    const m = /^(\d+|None)\|(\d+|None)\|(.*)$/m.exec(p.stdout);
    if (p.code === 1 && m) {
      const num = (s: string) => (s === 'None' ? null : Number(s));
      return build(checker, [{ line: num(m[1]), column: num(m[2]), message: m[3].trim(), severity: 'error' }], started);
    }
    return skipped(checker, 'controllo python non riuscito', started);
  }
  return skipped(checker, 'python non disponibile', started);
}

// ------------------------------------------------------------------ entry point
export async function runSyntaxDiagnostics(absPath: string, content: string, opts: DiagnosticsOptions = {}): Promise<DiagnosticsResult> {
  const started = Date.now();
  try {
    switch (diagnosticsLanguage(absPath)) {
      case 'powershell':
        return await checkPowerShell(absPath, opts, started);
      case 'batch':
        return build('batch-lint', checkBatchScript(content), started);
      case 'json': {
        const jsonc = isJsonc(absPath);
        return build(jsonc ? 'jsonc' : 'json', checkJsonText(content, { jsonc }), started);
      }
      case 'javascript':
        return await checkJavaScript(absPath, content, opts, started);
      case 'python':
        return await checkPython(absPath, opts, started);
      case 'typescript':
        // `node --check` does not strip types (valid TS is reported as SyntaxError): no reliable syntax-only check.
        return skipped('typescript', TS_SKIP_NOTE, started);
      default:
        return skipped('none', 'non supportato', started);
    }
  } catch (e) {
    return skipped('none', `errore interno: ${e instanceof Error ? e.message : String(e)}`, started);
  }
}

// ------------------------------------------------------------------ formatting
function issueLine(i: SyntaxIssue): string {
  const where = [i.line !== null ? `riga ${i.line}` : '', i.column !== null ? `col ${i.column}` : ''].filter(Boolean).join(', ');
  return `- ${where ? `${where}: ` : ''}${i.message}`;
}

function listIssues(issues: SyntaxIssue[]): string[] {
  const lines = issues.slice(0, MAX_LISTED).map(issueLine);
  if (issues.length > MAX_LISTED) lines.push(`- … altri ${issues.length - MAX_LISTED}`);
  return lines;
}

export function formatDiagnostics(displayPath: string, r: DiagnosticsResult): string {
  switch (r.status) {
    case 'ok':
      return `Sintassi OK (${r.checker}, ${r.durationMs} ms).`;
    case 'warnings':
      return [`Sintassi OK con avvisi (${r.checker}):`, ...listIssues(r.issues)].join('\n');
    case 'errors':
      return [
        '[DIAGNOSTICA AUTOMATICA — ERRORI SINTATTICI RILEVATI]',
        `File: ${displayPath} (${r.checker})`,
        ...listIssues(r.issues),
        'Correggi ORA questi errori con edit_file (rileggi le righe con read_file se serve) prima di eseguire comandi o test: il file così com’è non può funzionare.',
      ].join('\n');
    default:
      return r.checker === 'none' && r.note === 'non supportato' ? '' : `Diagnostica sintattica saltata: ${r.note ?? 'motivo sconosciuto'}.`;
  }
}
