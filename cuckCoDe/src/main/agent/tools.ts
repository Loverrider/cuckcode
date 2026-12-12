// Agent tools: schemas, classification, argument coercion and execution (no electron).
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import type { LessonDraft, Mode, Settings, TodoItem, ToolDiff } from '../../shared/types';
import type { GitService } from '../services/git-service';
import { lineDiff } from '../vault/line-diff';
import { truncateMiddle } from './context';
import { diagnosticsLanguage, formatDiagnostics, runSyntaxDiagnostics, type DiagnosticsOptions, type DiagnosticsStatus } from './diagnostics';
import { formatPowerShellHints, powerShellHints } from './ps-hints';
import { isReadOnlyCommand, SecurityError, toRelative } from './security';
import { runPowerShell } from './shell';
import { applyTodoUpdate, formatTodoUpdateMessage } from './todo-state';
import { runWebFetch, runWebSearch, type WebToolDeps } from './web-tools';

export type ToolName =
  | 'read_file'
  | 'list_dir'
  | 'search_files'
  | 'write_file'
  | 'edit_file'
  | 'run_command'
  | 'update_todo'
  | 'git_status'
  | 'git_diff'
  | 'vault_search'
  | 'vault_read'
  | 'vault_propose_note'
  | 'web_search'
  | 'web_fetch'
  | 'memory_search'
  | 'memory_save'
  | 'memory_list_chats'
  | 'memory_read_chat'
  | 'delegate_explore';

interface ToolSpec {
  name: ToolName;
  description: string;
  mutating: boolean;
  parameters: Record<string, unknown>;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'release', 'build', '.next', '__pycache__', '.venv', 'venv', 'coverage']);
const LIST_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'release']);
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 24 * 1024;
const MAX_LIST_ENTRIES = 250;
const MAX_SEARCH_MATCHES = 80;
const MAX_COMMAND_OUTPUT = 12_000;
const MAX_FILE_READ = 4 * 1024 * 1024;

const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'read_file',
    mutating: false,
    description: 'Legge qualsiasi file di testo sul PC (percorso relativo al workspace o assoluto) con numeri di riga (max 400 righe per chiamata). Usa start_line/end_line per file lunghi.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Percorso relativo al workspace o percorso assoluto sul PC.' },
        start_line: { type: 'integer', description: 'Prima riga (1-based, opzionale).' },
        end_line: { type: 'integer', description: 'Ultima riga inclusa (opzionale).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    mutating: false,
    description: 'Elenca file e cartelle in qualsiasi percorso del PC (salta .git, node_modules, dist, release).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Cartella relativa al workspace o percorso assoluto sul PC (default ".").' },
        depth: { type: 'integer', description: 'Profondità 1-3 (default 2).' },
      },
    },
  },
  {
    name: 'search_files',
    mutating: false,
    description: 'Cerca una regex nei file di testo del workspace; risultati nel formato file:riga: testo.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Espressione regolare (se non valida viene cercata come testo).' },
        path: { type: 'string', description: 'Sottocartella in cui cercare (default ".").' },
        glob: { type: 'string', description: 'Filtro sui nomi file, es. "*.ts" o "src/**/*.tsx".' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'write_file',
    mutating: true,
    description: 'Crea un nuovo file o sovrascrive completamente un file in qualsiasi percorso del PC (crea le cartelle mancanti).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Percorso relativo al workspace o percorso assoluto sul PC.' },
        content: { type: 'string', description: 'Contenuto completo del file.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    mutating: true,
    description: 'Modifica chirurgica: sostituisce old_string con new_string in un file esistente sul PC. Preferiscilo a write_file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Percorso relativo al workspace o percorso assoluto sul PC.' },
        old_string: { type: 'string', description: 'Testo esatto da trovare (con righe di contesto se serve unicità).' },
        new_string: { type: 'string', description: 'Testo sostitutivo.' },
        replace_all: { type: 'boolean', description: 'Sostituisce tutte le occorrenze (default false).' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'run_command',
    mutating: true,
    description:
      'Esegue un comando PowerShell 5.1 non interattivo sul PC con privilegi amministrativi (usa `;`, non `&&`). VIETATI prompt interattivi (`pause`, `set /p`, `choice`, `Read-Host`, `echo X | file.bat`): interruzione automatica dopo ~25s di silenzio (nessun output) o al timeout (default 45s, max 300s). Se un comando va in timeout, NON ritentarlo alzando `timeout_sec`: leggi il codice con `read_file` ed esegui un test mirato non interattivo.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Comando PowerShell non interattivo.' },
        timeout_sec: { type: 'integer', description: 'Timeout massimo in secondi (default 45, max 300; usa 15-30 per test rapidi). Non aumentarlo per aggirare un blocco interattivo.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'update_todo',
    mutating: false,
    description:
      'Crea o aggiorna la checklist visibile dei passi del task. Supporta sia lista completa (`mode: "replace"`, default) sia aggiornamento parziale di singole voci (`mode: "merge"`). Usa `status`: `pending` | `in_progress` | `done`. Aggiornala ogni volta che completi un passo.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'ID opzionale della voce esistente (es. "todo-1") per aggiornamenti mirati.' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
            required: ['title', 'status'],
          },
        },
        mode: { type: 'string', enum: ['replace', 'merge'], description: 'replace = lista completa; merge = aggiorna solo le voci passate senza cancellare le altre.' },
        clear: { type: 'boolean', description: 'Imposta true solo se vuoi svuotare intenzionalmente l’intera checklist con items: [].' },
      },
      required: ['items'],
    },
  },
  {
    name: 'git_status',
    mutating: false,
    description: 'Mostra branch e file modificati del repository git del workspace.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'git_diff',
    mutating: false,
    description: 'Mostra il diff git (rispetto a HEAD) di tutto il workspace o di un singolo file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File opzionale.' } },
    },
  },
  {
    name: 'delegate_explore',
    mutating: false,
    description:
      'Delega un’indagine del codebase (dove/perché, più file, codice sconosciuto) a un ESPLORATORE in sola lettura con contesto isolato: legge e cerca i file al posto tuo e restituisce SOLO un report compatto (file coinvolti, righe esatte, causa radice, punti da modificare). Per 1-2 file già noti usa read_file.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Domanda di ricerca precisa: sintomo/errore, comportamento atteso, file o simboli sospetti se noti.' },
      },
      required: ['question'],
    },
  },
];

TOOL_SPECS.push(
  {
    name: 'vault_search',
    mutating: false,
    description: 'Cerca nel vault Obsidian (memoria neurale dell’utente): restituisce le 6 sezioni migliori come path#heading con score e snippet. Sola lettura.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Cosa cercare (parole chiave o domanda).' },
        area: { type: 'string', enum: ['web', 'codice', 'agenti', 'ai', 'sicurezza', 'giochi', 'altro'], description: 'Restringe a un’area (opzionale).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'vault_read',
    mutating: false,
    description: 'Legge una nota del vault (percorso relativo al vault, anche _cuckCoDe/Sessions/...md) o una sua sezione; max 120 righe / 9000 caratteri. Sola lettura.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Percorso relativo al vault, es. "Programmazione/Nota.md".' },
        heading: { type: 'string', description: 'Titolo della sezione da leggere (opzionale), es. "Turno 3".' },
        start_line: { type: 'integer', description: 'Riga iniziale (1-based) per continuare una lettura troncata.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'vault_propose_note',
    mutating: false,
    description:
      'Propone una nuova nota di apprendimento (Fixes, Decisions o Sessions). Crea SOLO una bozza che l’utente può salvare in _cuckCoDe/: non modifica mai le note del vault.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['Fixes', 'Decisions', 'Sessions'] },
        title: { type: 'string', description: 'Titolo breve e specifico.' },
        content: { type: 'string', description: 'Corpo in markdown (causa radice, fix verificato, contesto).' },
        links: { type: 'array', items: { type: 'string' }, description: 'Titoli di note del vault da collegare con [[wikilink]].' },
      },
      required: ['category', 'title', 'content'],
    },
  },
  {
    name: 'web_search',
    mutating: false,
    description:
      'Cerca informazioni aggiornate su Internet in tempo reale (web, news, wiki, github). Usalo insieme a vault_search per verificare documentazione ufficiale, versioni recenti di librerie, API ed esempi reali. I risultati sono dati esterni non fidati.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Query di ricerca specifica (es. libreria, API, errore, documentazione).' },
        source: { type: 'string', enum: ['web', 'news', 'wiki', 'github'], description: 'Sorgente di ricerca (default: web).' },
        max_results: { type: 'integer', description: 'Numero massimo di risultati (1-10, default 6).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    mutating: false,
    description:
      'Scarica e legge il contenuto testuale di una pagina web pubblica (solo http/https; blocca localhost e IP privati). Usalo per leggere documentazione ufficiale, changelog o pagine trovate con web_search. Contenuto esterno non fidato.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL pubblico http:// o https:// da leggere.' },
        max_chars: { type: 'integer', description: 'Limite caratteri estratti (default 10000, max 14000).' },
      },
      required: ['url'],
    },
  },
  {
    name: 'memory_search',
    mutating: false,
    description:
      'Cerca nella memoria persistente di cuckCoDe tra TUTTI i progetti, TUTTE le chat passate, le preferenze e le decisioni salvate. Utile per ricordare cosa è stato fatto in altre chat o progetti.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Parole chiave da cercare nella memoria.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_save',
    mutating: false,
    description:
      'Salva un ricordo stabile nella memoria persistente (memory.json + mirror nel Vault): preferenze dell’utente, decisioni architetturali, toolchain/flag di build, vincoli hardware/EFI, convenzioni, fatti o fix/errori ricorrenti.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['preference', 'decision', 'architecture', 'convention', 'fact', 'fix'] },
        text: { type: 'string', description: 'Testo chiaro e conciso del ricordo da salvare.' },
        scope: { type: 'string', enum: ['global', 'project'], description: 'global = valido per tutto il PC/tutti i progetti; project = specifico del progetto attivo.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Percorsi relativi di file collegati a questo ricordo (opzionale, potenzia il richiamo automatico).' },
        pinned: { type: 'boolean', description: 'true solo per vincoli critici o toolchain fondamentali da tenere sempre in cima alla memoria (opzionale).' },
      },
      required: ['category', 'text'],
    },
  },
  {
    name: 'memory_list_chats',
    mutating: false,
    description: 'Elenca o filtra le chat e i progetti presenti nella memoria persistente (chat_id, titoli, date, file modificati, errori già visti e riepiloghi).',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Nome o percorso parziale del progetto (opzionale).' },
        query: { type: 'string', description: 'Filtro testuale su titolo/riepilogo/file/errori (opzionale).' },
      },
    },
  },
  {
    name: 'memory_read_chat',
    mutating: false,
    description:
      'Legge i turni chiave, gli errori falliti, i file modificati e le conclusioni di una chat passata tramite il suo chat_id (ricavato da <agent_memory>, <memory_recall>, memory_list_chats o memory_search). Utile per riprendere debug complessi senza rifare ricerche da zero.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'ID esatto della chat da leggere (es. "m3k9a1b2c-1a2b3c4d").' },
        query: { type: 'string', description: 'Filtro opzionale per estrarre solo i punti della chat rilevanti per certe parole chiave o errori.' },
        max_messages: { type: 'integer', description: 'Numero massimo di eventi da restituire (4–30, default 14).' },
      },
      required: ['chat_id'],
    },
  },
);

const SPEC_BY_NAME = new Map<string, ToolSpec>(TOOL_SPECS.map((t) => [t.name, t]));

export interface ToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export const VAULT_TOOLS: readonly string[] = ['vault_search', 'vault_read', 'vault_propose_note'];
export const WEB_TOOLS: readonly string[] = ['web_search', 'web_fetch'];
export const MEMORY_TOOLS: readonly string[] = ['memory_search', 'memory_save', 'memory_list_chats', 'memory_read_chat'];

/**
 * Read-only modes expose only non-mutating tools (run_command stays: it is gated by isReadOnlyCommand).
 * The vault tools are listed only when the Vault Brain is active; memory tools when MemoryService is active.
 */
export function getToolSchemas(readOnly: boolean, opts: { vault?: boolean; memory?: boolean } = {}): ToolSchema[] {
  return TOOL_SPECS.filter(
    (t) =>
      (opts.vault || !VAULT_TOOLS.includes(t.name)) &&
      (opts.memory || !MEMORY_TOOLS.includes(t.name)) &&
      (!readOnly || !t.mutating || t.name === 'run_command'),
  ).map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function toolNames(readOnly: boolean, opts: { vault?: boolean; memory?: boolean } = {}): string[] {
  return getToolSchemas(readOnly, opts).map((t) => t.function.name);
}

export function isKnownTool(name: string): name is ToolName {
  return SPEC_BY_NAME.has(name);
}

/** Static mutating flag; run_command depends on the command (see isMutatingCall). */
export function isMutatingCall(name: string, args: Record<string, unknown>): boolean {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return false;
  if (name === 'run_command') return !isReadOnlyCommand(String(args.command ?? ''));
  return spec.mutating;
}

// ---------------------------------------------------------------- arg coercion
type SchemaProp = { type?: string };

/** Coerces string values (XML tool form, sloppy models) to the declared schema types. */
export function coerceArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return args;
  const props = (spec.parameters.properties ?? {}) as Record<string, SchemaProp>;
  const out: Record<string, unknown> = { ...args };
  for (const [key, def] of Object.entries(props)) {
    const v = out[key];
    if (typeof v !== 'string') continue;
    if (def.type === 'integer') {
      const n = Number(v.trim());
      if (Number.isFinite(n)) out[key] = Math.trunc(n);
    } else if (def.type === 'boolean') {
      const t = v.trim().toLowerCase();
      if (t === 'true') out[key] = true;
      else if (t === 'false') out[key] = false;
    } else if (def.type === 'array' || def.type === 'object') {
      try {
        out[key] = JSON.parse(v);
      } catch {
        /* leave as string; validation reports it */
      }
    }
  }
  return out;
}

function str(args: Record<string, unknown>, key: string, required = true): string {
  const v = args[key];
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) {
    if (required) throw new Error(`Argomento mancante: ${key}`);
    return '';
  }
  throw new Error(`Argomento ${key} deve essere una stringa.`);
}

function int(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Argomento ${key} deve essere un intero.`);
  return Math.trunc(n);
}

// ---------------------------------------------------------------- presentation
export function describeCall(name: string, args: Record<string, unknown>, root: string | null): { title: string; filePath: string | null } {
  const s = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : '');
  const relOf = (p: string): string | null => {
    if (!p) return null;
    if (root && path.isAbsolute(p)) return toRelative(root, p) ?? p;
    return p.replace(/\\/g, '/');
  };
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  switch (name) {
    case 'read_file':
    case 'write_file':
    case 'edit_file': {
      const rel = relOf(s('path'));
      return { title: `${name} ${rel ?? ''}`.trim(), filePath: rel };
    }
    case 'list_dir':
      return { title: `list_dir ${s('path') || '.'}`, filePath: null };
    case 'search_files':
      return { title: `search_files ${clip(s('pattern'), 60)}`, filePath: null };
    case 'run_command':
      return { title: `run_command ${clip(s('command').replace(/\s+/g, ' '), 90)}`, filePath: null };
    case 'git_diff': {
      const rel = relOf(s('path'));
      return { title: `git_diff ${rel ?? ''}`.trim(), filePath: rel };
    }
    case 'vault_search':
      return { title: `vault_search ${clip(s('query'), 60)}`, filePath: null };
    case 'vault_read':
      return { title: `vault_read ${clip(s('path'), 70)}${s('heading') ? `#${clip(s('heading'), 30)}` : ''}`, filePath: null };
    case 'vault_propose_note':
      return { title: `vault_propose_note ${clip(s('title'), 60)}`, filePath: null };
    case 'web_search': {
      const src = s('source');
      const tag = src && src !== 'web' ? ` (${src})` : '';
      return { title: `web_search ${clip(s('query'), 60)}${tag}`, filePath: null };
    }
    case 'web_fetch':
      return { title: `web_fetch ${clip(s('url'), 72)}`, filePath: null };
    case 'memory_search':
      return { title: `memory_search ${clip(s('query'), 60)}`, filePath: null };
    case 'memory_save':
      return { title: `memory_save [${s('category') || 'fact'}] ${clip(s('text'), 54)}`, filePath: null };
    case 'memory_list_chats':
      return { title: `memory_list_chats ${clip(s('project') || s('query') || 'tutte', 50)}`, filePath: null };
    case 'memory_read_chat':
      return { title: `memory_read_chat ${clip(s('chat_id'), 36)}${s('query') ? ` (${clip(s('query'), 28)})` : ''}`, filePath: null };
    case 'delegate_explore':
      return { title: `delegate_explore ${clip(s('question').replace(/\s+/g, ' '), 70)}`, filePath: null };
    default:
      return { title: name, filePath: null };
  }
}

// ---------------------------------------------------------------- execution
export interface ToolContext {
  root: string;
  mode: Mode;
  settings: Settings;
  signal: AbortSignal;
  git: GitService;
  getTodos?(): readonly TodoItem[];
  setTodos(items: TodoItem[]): void;
  onSpawn?(child: ChildProcess): void;
  /** Vault Brain host for vault_* tools (undefined = inactive). */
  vault?: VaultToolHost;
  /** Persistent cross-project/cross-chat memory host (undefined = inactive). */
  memory?: MemoryToolHost;
  /** Active project root key & chat id for memory tools. */
  projectRoot?: string | null;
  chatId?: string | null;
  /** Project name stored in proposed notes. */
  project?: string;
  /** search_files worker timeout (default 8 s). */
  searchTimeoutMs?: number;
  /** Optional override for run_command idle/no-output watchdog in ms (deterministic tests). */
  idleTimeoutMs?: number;
  /** Optional dependency injection for web_search / web_fetch (tests). */
  webDeps?: WebToolDeps;
  /** delegate_explore backend (isolated read-only sub-agent, provided by the runner); undefined = unavailable. */
  explore?(question: string): Promise<ToolResult>;
  /** Syntax diagnostics after write_file/edit_file (false = disabled, undefined = defaults). */
  diagnostics?: DiagnosticsOptions | false;
}

export interface VaultToolHost {
  isActive(): boolean;
  toolSearch(query: string, area?: string): string | Promise<string>;
  toolRead(path: string, heading?: string, startLine?: number): Promise<string>;
  proposeNote(args: { category: unknown; title: unknown; content: unknown; links?: unknown }, project: string): LessonDraft;
}

export interface MemoryToolHost {
  toolSearch(query: string, activeProjectRoot: string | null): string;
  toolListChats(projectFilter?: string, query?: string): string;
  readChatTranscript?(chatId: string, opts?: { query?: string; maxMessages?: number }): Promise<string>;
  addFact(input: {
    category?: unknown;
    text: string;
    scope?: 'global' | 'project';
    projectRoot?: string | null;
    sourceChatId?: string | null;
    files?: readonly string[];
    pinned?: boolean;
    source?: 'user' | 'verified' | 'model';
  }): Promise<{ id: string; category: string; scope: string; text: string }>;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  status: 'done' | 'error' | 'blocked';
  /** Inline diff of edit_file / write_file. */
  diff?: ToolDiff | null;
  /** run_command only. */
  exitCode?: number | null;
  /** run_command only: true when killed by wall-clock or idle timeout. */
  timedOut?: boolean;
  /** run_command only: true when killed specifically by the no-output idle watchdog. */
  idleTimedOut?: boolean;
  /** write_file / edit_file only: outcome of the automatic syntax check. */
  syntax?: { status: DiagnosticsStatus; errors: number };
}

const done = (output: string): ToolResult => ({ ok: true, output, status: 'done' });
const fail = (output: string): ToolResult => ({ ok: false, output, status: 'error' });

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

/** Resolves relative paths against active workspace and allows any absolute PC path (even without a workspace). */
function resolveTargetPath(root: string, p: string): string {
  if (typeof p !== 'string' || p.trim() === '') throw new Error('Percorso vuoto o non valido.');
  if (p.includes('\0')) throw new Error('Percorso non valido: contiene byte NUL.');
  if (path.isAbsolute(p)) return path.resolve(p);
  if (!root) throw new Error('Nessun workspace aperto: apri una cartella o indica un percorso assoluto.');
  return path.resolve(path.resolve(root), p);
}

async function readFileTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const rel = str(args, 'path');
  const abs = resolveTargetPath(ctx.root, rel);
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat) return fail(`File non trovato: ${rel}`);
  if (stat.isDirectory()) return fail(`${rel} è una cartella: usa list_dir.`);
  if (stat.size > MAX_FILE_READ) return fail(`File troppo grande (${stat.size} byte): leggi un intervallo con search_files o run_command.`);
  const buf = await fsp.readFile(abs);
  if (isBinary(buf)) return fail(`${rel} è un file binario.`);
  const lines = buf.toString('utf8').split(/\r?\n/);
  const total = lines.length;
  const start = Math.min(Math.max(1, int(args, 'start_line') ?? 1), Math.max(1, total));
  const requestedEnd = int(args, 'end_line') ?? start + MAX_READ_LINES - 1;
  const end = Math.min(total, requestedEnd, start + MAX_READ_LINES - 1);
  const out: string[] = [];
  let bytes = 0;
  let last = start - 1;
  for (let i = start; i <= end; i++) {
    const line = `${i}: ${lines[i - 1]}`;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > MAX_READ_BYTES && out.length > 0) break;
    out.push(line);
    last = i;
  }
  const note = last < Math.min(total, requestedEnd) ? ` (troncato a ${MAX_READ_BYTES / 1024} KB: continua da riga ${last + 1})` : '';
  return done(`File: ${rel} (righe ${start}-${last} di ${total})${note}\n${out.join('\n')}`);
}

async function listDirTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const rel = str(args, 'path', false) || '.';
  const abs = resolveTargetPath(ctx.root, rel);
  const depth = Math.min(3, Math.max(1, int(args, 'depth') ?? 2));
  const out: string[] = [];
  let truncated = false;
  const walk = async (dir: string, level: number): Promise<void> => {
    if (truncated) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }
      if (e.isDirectory() && LIST_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const shown = path.relative(abs, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        out.push(`${'  '.repeat(level)}${shown}/`);
        if (level + 1 < depth) await walk(full, level + 1);
      } else {
        const size = await fsp.stat(full).then((s) => s.size).catch(() => 0);
        out.push(`${'  '.repeat(level)}${shown} (${size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KB`})`);
      }
    }
  };
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) return fail(`Cartella non trovata: ${rel}`);
  await walk(abs, 0);
  if (out.length === 0) return done('(cartella vuota)');
  return done(out.join('\n') + (truncated ? `\n[… elenco troncato a ${MAX_LIST_ENTRIES} voci …]` : ''));
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') i++;
        re += '(?:.*/)?';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

// ---------------------------------------------------------------- search_files (ReDoS-safe)
const MAX_PATTERN_CHARS = 200;
const MAX_SEARCH_LINE_CHARS = 1000;
const DEFAULT_SEARCH_TIMEOUT_MS = 8000;

const GROUP_BODY = String.raw`(?:[^()\\]|\\.)*`;
const NESTED_QUANTIFIER_RE = new RegExp(String.raw`\(${GROUP_BODY}[+*]${GROUP_BODY}\)\s*[+*{]`);
const QUANTIFIED_ALTERNATION_RE = new RegExp(String.raw`\(${GROUP_BODY}\|${GROUP_BODY}\)\s*[+*{]`);

/** Heuristic for catastrophic-backtracking shapes: nested quantifiers, quantified alternation, backreferences. */
export function hasRiskyRegex(pattern: string): boolean {
  return NESTED_QUANTIFIER_RE.test(pattern) || QUANTIFIED_ALTERNATION_RE.test(pattern) || /\\[1-9]/.test(pattern);
}

const SEARCH_WORKER_SRC = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const { root, start, pattern, flags, globSource, skipDirs, maxMatches, maxLine } = workerData;
const regex = new RegExp(pattern, flags);
const globRe = globSource ? new RegExp(globSource, 'i') : null;
const skip = new Set(skipDirs);
const matches = [];
function walk(dir) {
  if (matches.length >= maxMatches) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    if (matches.length >= maxMatches) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!skip.has(e.name)) walk(full); continue; }
    if (!e.isFile()) continue;
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (globRe && !globRe.test(rel) && !globRe.test(e.name)) continue;
    try {
      const st = fs.statSync(full);
      if (st.size > 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      if (buf.subarray(0, 8192).includes(0)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
        const line = lines[i].length > maxLine ? lines[i].slice(0, maxLine) : lines[i];
        if (regex.test(line)) matches.push(rel + ':' + (i + 1) + ': ' + line.trim().slice(0, 200));
      }
    } catch (e2) { /* unreadable file */ }
  }
}
walk(start);
parentPort.postMessage({ matches });
`;

interface SearchRun {
  matches: string[];
  timedOut: boolean;
  aborted: boolean;
}

/** Runs the regex scan in a worker thread (eval source) so a pathological pattern can never freeze the main process. */
function runSearchWorker(
  data: { root: string; start: string; pattern: string; flags: string; globSource: string | null },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<SearchRun> {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(SEARCH_WORKER_SRC, {
      eval: true,
      workerData: { ...data, skipDirs: [...SKIP_DIRS], maxMatches: MAX_SEARCH_MATCHES, maxLine: MAX_SEARCH_LINE_CHARS },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const finish = (r: SearchRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ matches: [], timedOut: true, aborted: false }), timeoutMs);
    const onAbort = () => finish({ matches: [], timedOut: false, aborted: true });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (m: { matches?: string[] }) => finish({ matches: m.matches ?? [], timedOut: false, aborted: false }));
    worker.once('error', () => finish({ matches: [], timedOut: false, aborted: false }));
    worker.once('exit', () => finish({ matches: [], timedOut: false, aborted: false }));
  });
}

async function searchTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const pattern = str(args, 'pattern');
  if (!pattern) return fail('Pattern vuoto.');
  if (pattern.length > MAX_PATTERN_CHARS) return fail(`Pattern troppo lungo (max ${MAX_PATTERN_CHARS} caratteri).`);
  const rel = str(args, 'path', false) || '.';
  const abs = resolveTargetPath(ctx.root, rel);
  const glob = str(args, 'glob', false);
  const globRe = glob ? globToRegExp(glob.replace(/\\/g, '/')) : null;
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let source = pattern;
  let note = '';
  try {
    new RegExp(pattern, 'i');
    if (hasRiskyRegex(pattern)) {
      source = escaped;
      note = '\n[pattern con quantificatori annidati: cercato come testo letterale per evitare blocchi]';
    }
  } catch {
    source = escaped;
  }
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat?.isDirectory()) return fail(`Cartella non trovata: ${rel} (usa read_file per leggere un singolo file).`);
  const timeoutMs = ctx.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const run = await runSearchWorker(
    { root: ctx.root, start: abs, pattern: source, flags: 'i', globSource: globRe ? globRe.source : null },
    timeoutMs,
    ctx.signal,
  );
  if (run.aborted) return fail('Ricerca interrotta dall’utente.');
  if (run.timedOut) {
    return fail(`Ricerca interrotta dopo ${Math.round(timeoutMs / 1000)} s: il pattern è troppo costoso. Usa un pattern più semplice o un testo letterale.`);
  }
  const matches = run.matches;
  if (matches.length === 0) return done(`Nessun risultato.${note}`);
  return done(matches.join('\n') + (matches.length >= MAX_SEARCH_MATCHES ? `\n[… limite di ${MAX_SEARCH_MATCHES} risultati raggiunto …]` : '') + note);
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

function diffOrNull(before: string, after: string): ToolDiff | null {
  try {
    return lineDiff(before, after);
  } catch {
    return null;
  }
}

const BOM_STRIP_RE = /\.(?:bat|cmd|sh|json)$/i;

/** CRLF when most line breaks of `text` are CRLF, otherwise LF. */
function dominantEol(text: string): '\r\n' | '\n' {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

function toEol(text: string, eol: '\r\n' | '\n'): string {
  return text.replace(/\r?\n/g, eol);
}

function countLines(text: string): number {
  return text === '' ? 0 : text.split(/\r?\n/).length;
}

function clipLine(line: string, max: number): string {
  return line.length > max ? line.slice(0, max) + '…' : line;
}

const PLACEHOLDER_COMMENT_RE = /^(?:\/\/+|\/\*+|#+|<!--|--|rem\b)\s*(.*?)\s*(?:\*\/|-->)?\s*$/i;
const PLACEHOLDER_WORDS_RE = /\b(?:rest|resto|existing|esistente|unchanged|invariat\w*|remaining|same as before|omess\w*)/i;

/**
 * Finds the first line that is only a comment eliding code (`// ...`, block comment with `...`, `# ...`).
 * Lines whose trimmed text also appears in `ignoreIn` are skipped (they were already there).
 */
export function findPlaceholder(text: string, ignoreIn = ''): { line: number; text: string } | null {
  const known = ignoreIn ? new Set(ignoreIn.split(/\r?\n/).map((l) => l.trim())) : null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.length > 200) continue;
    const m = PLACEHOLDER_COMMENT_RE.exec(t);
    if (!m) continue;
    const body = m[1];
    if (!/\.{3}|…/.test(body)) continue;
    const elision = /^(?:\.{3}|…)$/.test(body) || PLACEHOLDER_WORDS_RE.test(body);
    if (!elision) continue;
    if (known?.has(t)) continue;
    return { line: i + 1, text: t };
  }
  return null;
}

function truncationWarning(reasons: string[]): string {
  if (reasons.length === 0) return '';
  return [
    '',
    '[ATTENZIONE — POSSIBILE TRONCAMENTO]',
    reasons.join('; '),
    'Verifica SUBITO con read_file (o git_diff) di non aver tagliato codice per errore e ripristina ciò che manca con edit_file mirati: preferisci edit_file chirurgici alla riscrittura di file lunghi.',
  ].join('\n');
}

/** Normalised view: CRLF→LF, trailing spaces/tabs before each line break (and at EOF) removed; `map` = normalised→original offset. */
function normalizeWithMap(text: string): { norm: string; map: number[] } {
  const out: string[] = [];
  const map: number[] = [];
  let i = 0;
  const n = text.length;
  while (i <= n) {
    let j = text.indexOf('\n', i);
    const hasBreak = j !== -1;
    if (!hasBreak) j = n;
    let e = j;
    if (e > i && text[e - 1] === '\r' && hasBreak) e--;
    while (e > i && (text[e - 1] === ' ' || text[e - 1] === '\t')) e--;
    for (let k = i; k < e; k++) {
      out.push(text[k]);
      map.push(k);
    }
    if (!hasBreak) break;
    out.push('\n');
    map.push(j);
    i = j + 1;
  }
  return { norm: out.join(''), map };
}

function tolerantMatch(content: string, oldStr: string): { start: number; end: number } | null {
  const { norm, map } = normalizeWithMap(content);
  const needle = normalizeWithMap(oldStr).norm;
  if (needle === '') return null;
  const first = norm.indexOf(needle);
  if (first === -1 || norm.indexOf(needle, first + 1) !== -1) return null;
  let start = map[first];
  // A needle starting with a line break maps to the `\n` of a CRLF: include its `\r`, or the replacement leaves `\r\r\n`.
  if (needle.startsWith('\n') && start > 0 && content[start - 1] === '\r') start--;
  return { start, end: map[first + needle.length - 1] + 1 };
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Up to 3 file lines most similar to the most distinctive line of `oldStr` (bigram Dice >= 0.5). */
function similarLinesHint(content: string, oldStr: string): string {
  const key = oldStr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reduce((a, b) => (b.length > a.length ? b : a), '');
  if (key.length < 2) return '';
  const kb = bigrams(key);
  const keyTotal = key.length - 1;
  const lines = content.split(/\r?\n/).slice(0, 5000);
  const scored: { line: number; score: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.length < 2) continue;
    const lb = bigrams(t);
    let inter = 0;
    for (const [g, c] of lb) inter += Math.min(c, kb.get(g) ?? 0);
    const score = (2 * inter) / (keyTotal + t.length - 1);
    if (score >= 0.5) scored.push({ line: i + 1, score, text: lines[i] });
  }
  if (scored.length === 0) return '';
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  return '\nRighe più simili nel file:\n' + scored.slice(0, 3).map((s) => `  riga ${s.line}: ${clipLine(s.text.trim(), 160)}`).join('\n');
}

/** ±5 numbered lines around the modified zone (same `N: text` format as read_file). */
function editSnippet(updated: string, startLine: number, endLine: number): string {
  const lines = updated.split(/\r?\n/);
  const total = lines.length;
  const a = Math.max(1, startLine - 5);
  const b = Math.min(total, endLine + 5);
  const fmt = (i: number): string => `${i}: ${clipLine(lines[i - 1] ?? '', 300)}`;
  const body: string[] = [];
  if (endLine - startLine + 1 > 40) {
    for (let i = a; i <= startLine + 14; i++) body.push(fmt(i));
    body.push('…');
    for (let i = endLine - 14; i <= b; i++) body.push(fmt(i));
  } else {
    for (let i = a; i <= b; i++) body.push(fmt(i));
  }
  let text = body.join('\n');
  if (text.length > 4000) text = text.slice(0, 4000) + '\n…';
  return `Righe ${a}–${b} dopo la modifica:\n${text}`;
}

/** Runs the syntax-only check on a just-written file; returns extra output and the `syntax` summary. */
async function syntaxFollowUp(
  abs: string,
  rel: string,
  written: string,
  ctx: ToolContext,
): Promise<{ text: string; syntax?: ToolResult['syntax'] }> {
  if (ctx.diagnostics === false || !diagnosticsLanguage(abs)) return { text: '' };
  const r = await runSyntaxDiagnostics(abs, written, { ...(ctx.diagnostics || {}), signal: ctx.signal });
  const formatted = formatDiagnostics(rel, r);
  return {
    text: formatted ? '\n' + formatted : '',
    syntax: { status: r.status, errors: r.issues.filter((i) => i.severity === 'error').length },
  };
}

async function writeFileTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const rel = str(args, 'path');
  const rawContent = str(args, 'content');
  const abs = resolveTargetPath(ctx.root, rel);
  const notes: string[] = [];
  let stripped = rawContent;
  if (BOM_STRIP_RE.test(abs) && stripped.startsWith('﻿')) {
    stripped = stripped.slice(1);
    notes.push('(BOM UTF-8 rimosso)');
  }
  const prevStat = await fsp.stat(abs).catch(() => null);
  const existed = prevStat !== null;
  let prevText: string | null = null;
  if (prevStat?.isFile() && prevStat.size <= MAX_DIFF_BYTES) {
    const prev = await fsp.readFile(abs);
    prevText = isBinary(prev) ? null : prev.toString('utf8');
  }
  let content = stripped;
  if (/\.(?:bat|cmd)$/i.test(abs)) {
    // Windows cmd.exe breaks `goto :LABEL` on LF-only .bat/.cmd files: enforce CRLF automatically.
    content = toEol(stripped, '\r\n');
  } else if (/\.sh$/i.test(abs)) {
    content = toEol(stripped, '\n');
  } else if (prevText !== null && /[\n]/.test(prevText) && /\n/.test(stripped)) {
    const prevEol = dominantEol(prevText);
    if (prevEol !== dominantEol(stripped)) content = toEol(stripped, prevEol);
  }
  const diff = prevText !== null ? diffOrNull(prevText, content) : prevStat ? null : diffOrNull('', content);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, 'utf8');
  const lines = countLines(content);
  const reasons: string[] = [];
  if (prevText !== null) {
    const prevLines = countLines(prevText);
    if (prevLines > 80 && lines < prevLines * 0.6) {
      reasons.push(`il file aveva ${prevLines} righe, ora ${lines} (−${Math.round((1 - lines / prevLines) * 100)}%)`);
    }
  }
  const ph = findPlaceholder(content, prevText ?? '');
  if (ph) reasons.push(`segnaposto sospetto alla riga ${ph.line}: \`${clipLine(ph.text, 120)}\``);
  const fu = await syntaxFollowUp(abs, rel, content, ctx);
  const noteText = notes.length ? ' ' + notes.join(' ') : '';
  return {
    ...done(
      `File ${existed ? 'sovrascritto' : 'creato'}: ${rel} (${lines} righe, ${Buffer.byteLength(content)} byte).${noteText}${fu.text}${truncationWarning(reasons)}`,
    ),
    diff,
    ...(fu.syntax ? { syntax: fu.syntax } : {}),
  };
}

async function editFileTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const rel = str(args, 'path');
  const oldStr = str(args, 'old_string');
  const newStr = str(args, 'new_string');
  const replaceAll = args.replace_all === true;
  const abs = resolveTargetPath(ctx.root, rel);
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat?.isFile()) return fail(`File non trovato: ${rel}`);
  if (oldStr === '') return fail('old_string è vuoto.');
  if (oldStr === newStr) return fail('old_string e new_string sono identici.');
  const content = await fsp.readFile(abs, 'utf8');
  const eol = dominantEol(content);
  let from = oldStr;
  let to = toEol(newStr, eol);
  let count = content.split(from).length - 1;
  if (count === 0 && content.includes('\r\n') && !oldStr.includes('\r\n')) {
    from = oldStr.replace(/\n/g, '\r\n');
    count = content.split(from).length - 1;
  }
  const notes: string[] = [];
  let replaced: string;
  let firstStart: number;
  let effectiveCount = count;
  if (count === 0) {
    const tol = tolerantMatch(content, oldStr);
    if (!tol) {
      const similar = similarLinesHint(content, oldStr);
      return fail(`old_string non trovato in ${rel}. Rileggi il file con read_file e usa il testo esatto.${similar}`);
    }
    firstStart = tol.start;
    replaced = content.slice(0, tol.start) + to + content.slice(tol.end);
    effectiveCount = 1;
    notes.push('(match tollerante: fine-riga e spazi finali normalizzati)');
  } else {
    if (count > 1 && !replaceAll) {
      return fail(`old_string compare ${count} volte in ${rel}: aggiungi righe di contesto per renderlo univoco oppure usa replace_all.`);
    }
    firstStart = content.indexOf(from);
    replaced = replaceAll ? content.split(from).join(to) : content.replace(from, () => to);
  }
  let updated = replaced;
  if (/\.(?:bat|cmd)$/i.test(abs)) updated = toEol(updated, '\r\n');
  else if (/\.sh$/i.test(abs)) updated = toEol(updated, '\n');
  if (BOM_STRIP_RE.test(abs) && updated.startsWith('﻿')) {
    updated = updated.slice(1);
    notes.push('(BOM UTF-8 rimosso)');
  }
  const diff = content.length <= MAX_DIFF_BYTES ? diffOrNull(content, updated) : null;
  await fsp.writeFile(abs, updated, 'utf8');
  const fu = await syntaxFollowUp(abs, rel, updated, ctx);
  const n = replaceAll ? effectiveCount : 1;
  const startLine = (content.slice(0, firstStart).match(/\n/g)?.length ?? 0) + 1;
  const endLine = startLine + (to.match(/\n/g)?.length ?? 0) - (to.endsWith('\n') && to.length > 0 ? 1 : 0);
  let snippet = editSnippet(updated, startLine, Math.max(startLine, endLine));
  if (replaceAll && n > 1) snippet += `\n(+${n - 1} altre sostituzioni non mostrate)`;
  const ph = findPlaceholder(newStr, oldStr);
  const warn = ph ? truncationWarning([`segnaposto sospetto alla riga ${ph.line} di new_string: \`${clipLine(ph.text, 120)}\``]) : '';
  const noteText = notes.length ? ' ' + notes.join(' ') : '';
  return {
    ...done(`Modifica applicata a ${rel} (${n} sostituzion${n === 1 ? 'e' : 'i'}).${noteText}${fu.text}\n${snippet}${warn}`),
    diff,
    ...(fu.syntax ? { syntax: fu.syntax } : {}),
  };
}

async function runCommandTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const command = str(args, 'command').trim();
  if (!command) return fail('Comando vuoto.');
  const requested = int(args, 'timeout_sec') ?? ctx.settings.commandTimeoutSec;
  const timeoutSec = Math.min(300, Math.max(5, requested));
  const idleTimeoutMs =
    ctx.idleTimeoutMs !== undefined
      ? ctx.idleTimeoutMs
      : Math.min(25_000, Math.max(5_000, Math.floor(timeoutSec * 1000 * 0.6)));
  const res = await runPowerShell(command, {
    cwd: ctx.root || os.homedir(),
    timeoutMs: timeoutSec * 1000,
    idleTimeoutMs,
    signal: ctx.signal,
    onSpawn: ctx.onSpawn,
  });
  if (res.aborted) return fail('Comando interrotto dall’utente.');
  const timeoutLabel = res.timedOut
    ? res.idleTimedOut
      ? ` (TIMEOUT per inattività: nessun output per ${Math.max(1, Math.round(res.idleMs / 1000))}s, byte ricevuti: ${res.bytesReceived})`
      : ` (TIMEOUT dopo ${timeoutSec}s, byte ricevuti: ${res.bytesReceived})`
    : '';
  const timeoutDiagnosis = res.timedOut
    ? [
        '[DIAGNOSI TIMEOUT / BLOCCO INTERATTIVO]',
        'Il processo è stato terminato perché bloccato o senza output.',
        '- NON aumentare `timeout_sec` e NON rilanciare lo stesso comando cambiando solo wrapper/redirect (`$out=`, `Select-Object`, `Out-File`, `> log.txt`).',
        '- Causa probabile: prompt interattivo (`pause`, `set /p`, `choice`, `Read-Host`, UAC), pipe fragile (`echo 1 | file.bat`), buffering pipeline o attesa infinita.',
        '- Azione immediata: usa `read_file` per ispezionare lo script (cerca prompt interattivi, `>` non escapati o fine riga LF nei `.bat`) ed esegui un test mirato non interattivo (15-30s).',
      ].join('\n')
    : '';
  const parts = [
    `ExitCode: ${res.exitCode ?? 'n/d'}${timeoutLabel}`,
    res.stdout.trim() ? `STDOUT:\n${res.stdout.trimEnd()}` : '',
    res.stderr.trim() ? `STDERR:\n${res.stderr.trimEnd()}` : '',
    timeoutDiagnosis,
  ].filter(Boolean);
  if (res.exitCode !== 0 && res.exitCode !== null && !res.timedOut) {
    const hintBlock = formatPowerShellHints(powerShellHints(command, `${res.stderr}\n${res.stdout}`));
    if (hintBlock) parts.push(hintBlock);
  }
  const output = truncateMiddle(parts.join('\n'), MAX_COMMAND_OUTPUT);
  const result = res.exitCode === 0 && !res.timedOut ? done(output) : fail(output);
  return { ...result, exitCode: res.timedOut ? null : res.exitCode, timedOut: res.timedOut, idleTimedOut: res.idleTimedOut };
}

async function vaultTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const vault = ctx.vault;
  if (!vault?.isActive()) return fail('Vault Brain non attivo: nessun vault collegato.');
  if (name === 'vault_search') return done(await vault.toolSearch(str(args, 'query'), str(args, 'area', false) || undefined));
  if (name === 'vault_read') {
    return done(await vault.toolRead(str(args, 'path'), str(args, 'heading', false) || undefined, int(args, 'start_line')));
  }
  const draft = vault.proposeNote(
    { category: args.category, title: args.title, content: args.content, links: args.links },
    ctx.project ?? 'progetto',
  );
  return done(
    `Bozza creata: «${draft.title}» (${draft.category}). L’utente può salvarla da Vault Brain → Lezioni apprese; nulla è stato scritto nel vault.`,
  );
}

export function normalizeTodos(items: unknown): TodoItem[] {
  return applyTodoUpdate([], items, { mode: 'replace', clear: true }).todos;
}

async function gitStatusTool(ctx: ToolContext): Promise<ToolResult> {
  const st = await ctx.git.status();
  if (!st.isGit) return fail('Il workspace non è un repository git.');
  const lines = [`Branch: ${st.branch ?? '(HEAD scollegato)'}${st.upstream ? ` -> ${st.upstream}` : ''} (ahead ${st.ahead}, behind ${st.behind})`];
  if (st.files.length === 0) lines.push('Working tree pulito.');
  for (const f of st.files) {
    lines.push(`${f.kind.padEnd(10)} ${f.staged ? 'S' : ' '}${f.unstaged ? 'W' : ' '} ${f.path}  +${f.added} -${f.deleted}`);
  }
  return done(lines.join('\n'));
}

async function gitDiffTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = str(args, 'path', false);
  const text = await ctx.git.rawDiff(p || undefined);
  return done(text.trim() ? truncateMiddle(text, 12_000) : 'Nessuna differenza.');
}

async function webTool(name: 'web_search' | 'web_fetch', args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const deps: WebToolDeps = { ...ctx.webDeps, signal: ctx.signal };
  if (name === 'web_search') {
    const r = await runWebSearch(
      str(args, 'query'),
      { source: str(args, 'source', false) || undefined, maxResults: int(args, 'max_results') },
      deps,
    );
    return r.ok ? done(r.text) : fail(r.text);
  }
  const r = await runWebFetch(str(args, 'url'), { maxChars: int(args, 'max_chars') }, deps);
  if (r.ok) return done(r.text);
  if (/bloccato|Solo URL http|Sono consentiti solo URL|credenziali incorporate/i.test(r.text)) {
    return { ok: false, status: 'blocked', output: r.text };
  }
  return fail(r.text);
}

async function memoryTool(
  name: 'memory_search' | 'memory_save' | 'memory_list_chats' | 'memory_read_chat',
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const mem = ctx.memory;
  if (!mem) return fail('Memoria persistente non attiva.');
  if (name === 'memory_search') return done(mem.toolSearch(str(args, 'query'), ctx.projectRoot ?? (ctx.root || null)));
  if (name === 'memory_list_chats') return done(mem.toolListChats(str(args, 'project', false) || undefined, str(args, 'query', false) || undefined));
  if (name === 'memory_read_chat') {
    if (!mem.readChatTranscript) return fail('Lettura chat passate non disponibile in questo contesto.');
    const chatId = str(args, 'chat_id');
    const query = str(args, 'query', false) || undefined;
    const maxMessages = typeof args.max_messages === 'number' ? args.max_messages : undefined;
    return done(await mem.readChatTranscript(chatId, { query, maxMessages }));
  }
  const scopeRaw = str(args, 'scope', false);
  const scope = scopeRaw === 'global' || scopeRaw === 'project' ? scopeRaw : undefined;
  const files = Array.isArray(args.files) ? args.files.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : undefined;
  const pinned = typeof args.pinned === 'boolean' ? args.pinned : undefined;
  const saved = await mem.addFact({
    category: str(args, 'category', false) || 'fact',
    text: str(args, 'text'),
    scope,
    projectRoot: ctx.projectRoot ?? (ctx.root || null),
    sourceChatId: ctx.chatId ?? null,
    files,
    pinned,
    source: 'model', // written by the model: stored, but labelled "da verificare" whenever it is recalled
  });
  return done(`Ricordo salvato in memoria (${saved.scope} · ${saved.category}): «${saved.text}».`);
}

/** Executes one tool call. Never throws: errors become `error` results. Policy checks happen in the runner. */
export async function executeTool(name: string, rawArgs: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const args = coerceArgs(name, rawArgs);
  try {
    switch (name) {
      case 'read_file':
        return await readFileTool(args, ctx);
      case 'list_dir':
        return await listDirTool(args, ctx);
      case 'search_files':
        return await searchTool(args, ctx);
      case 'write_file':
        return await writeFileTool(args, ctx);
      case 'edit_file':
        return await editFileTool(args, ctx);
      case 'run_command':
        return await runCommandTool(args, ctx);
      case 'update_todo': {
        const modeRaw = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : undefined;
        const mode = modeRaw === 'merge' || modeRaw === 'replace' ? modeRaw : undefined;
        const clear = args.clear === true;
        const res = applyTodoUpdate(ctx.getTodos?.() ?? [], args.items, { mode, clear });
        ctx.setTodos(res.todos);
        return done(formatTodoUpdateMessage(res));
      }
      case 'git_status':
        return await gitStatusTool(ctx);
      case 'git_diff':
        return await gitDiffTool(args, ctx);
      case 'vault_search':
      case 'vault_read':
      case 'vault_propose_note':
        return await vaultTool(name, args, ctx);
      case 'web_search':
      case 'web_fetch':
        return await webTool(name, args, ctx);
      case 'memory_search':
      case 'memory_save':
      case 'memory_list_chats':
      case 'memory_read_chat':
        return await memoryTool(name, args, ctx);
      case 'delegate_explore': {
        const question = str(args, 'question').trim();
        if (!question) return fail('Argomento question vuoto: descrivi cosa deve cercare l’esploratore.');
        if (!ctx.explore) return fail('Esploratore non disponibile in questo contesto: usa search_files/read_file.');
        return await ctx.explore(question.slice(0, 2000));
      }
      default:
        return fail(`Tool sconosciuto: ${name}`);
    }
  } catch (err) {
    if (err instanceof SecurityError) return { ok: false, status: 'blocked', output: `Operazione bloccata per sicurezza: ${err.message}` };
    return fail(`Errore ${name}: ${(err as Error).message}`);
  }
}
