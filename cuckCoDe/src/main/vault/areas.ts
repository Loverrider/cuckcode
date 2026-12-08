// Vault areas: folder -> area map, per-turn area detection, project stack terms (pure except detectStackTerms).
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { VaultArea } from '../../shared/types';

export const ALL_AREAS: readonly VaultArea[] = ['web', 'codice', 'agenti', 'ai', 'sicurezza', 'giochi', 'altro'];
/** Areas accepted by `vault-context.cjs brief <area>`. */
export const BRIEF_AREAS: readonly VaultArea[] = ['web', 'giochi', 'agenti', 'ai', 'codice', 'sicurezza'];

/** Folder name -> area, keyed by the normalized name (lowercase, alphanumerics only). Italian and English names. */
const FOLDER_AREA: Record<string, VaultArea> = {
  webexcellence: 'web', web: 'web', frontend: 'web', frontenddesign: 'web', webdesign: 'web',
  programmazione: 'codice', code: 'codice', programming: 'codice', engineering: 'codice',
  agenticengineering: 'agenti', agents: 'agenti',
  aimachinelearning: 'ai', ai: 'ai', ml: 'ai',
  cybersecurity: 'sicurezza', security: 'sicurezza',
  sviluppogiochi: 'giochi', games: 'giochi', gamedev: 'giochi',
};
/** Legacy / loosely-named folders: a normalized name starting with one of these maps to the area (e.g. "Front-end ..." -> web). */
const FOLDER_PREFIX: ReadonlyArray<readonly [string, VaultArea]> = [
  ['frontend', 'web'],
  ['webdesign', 'web'],
];

const normFolder = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Per-vault folder -> area overrides (normalized top-level folder name -> area), from `<vault>/.cuckcode-vault.json`. */
export type AreaOverrides = ReadonlyMap<string, VaultArea>;
export const AREA_CONFIG_FILE = '.cuckcode-vault.json';
const AREA_CONFIG_MAX_BYTES = 64 * 1024;

/** Reads `{ "areas": { "<top-level folder>": "<area>" } }`; ignores a missing/oversized/invalid file, non-string and unknown areas. */
export async function loadAreaOverrides(root: string): Promise<Map<string, VaultArea>> {
  const out = new Map<string, VaultArea>();
  const file = path.join(root, AREA_CONFIG_FILE);
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return out;
    if (st.size > AREA_CONFIG_MAX_BYTES) {
      console.warn(`[vault] ${AREA_CONFIG_FILE} ignored: larger than 64 KB`);
      return out;
    }
    const j = JSON.parse(await fsp.readFile(file, 'utf8')) as { areas?: unknown };
    const areas = j && typeof j === 'object' ? j.areas : null;
    if (areas && typeof areas === 'object' && !Array.isArray(areas)) {
      for (const [folder, area] of Object.entries(areas as Record<string, unknown>)) {
        const key = normFolder(folder);
        if (key && isVaultArea(area)) out.set(key, area);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.warn(`[vault] ${AREA_CONFIG_FILE} ignored: ${(err as Error).message}`);
  }
  return out;
}

/** Area of a vault-relative path from its first-level folder (per-vault overrides win over the built-in mapping). */
export function areaOfPath(rel: string, overrides?: AreaOverrides): VaultArea {
  const norm = normFolder(rel.replace(/\\/g, '/').split('/')[0] ?? '');
  if (!norm) return 'altro';
  const o = overrides?.get(norm);
  if (o) return o;
  const exact = Object.prototype.hasOwnProperty.call(FOLDER_AREA, norm) ? FOLDER_AREA[norm] : undefined;
  if (exact) return exact;
  return FOLDER_PREFIX.find(([p]) => norm.startsWith(p))?.[1] ?? 'altro';
}

export function isVaultArea(v: unknown): v is VaultArea {
  return typeof v === 'string' && (ALL_AREAS as readonly string[]).includes(v);
}

const WEB_EXT = /\.(?:tsx|jsx|css|scss|sass|less|html?|vue|svelte|astro)\b/i;
const CODE_EXT = /\.(?:ts|js|mjs|cjs|py|cs|rs|go|java|kt|cpp|c|h|hpp|lua|luau|rb|php|swift|sh|ps1|psm1|bat|cmd|json|yml|yaml|toml|sql)\b/i;
const GAME_EXT = /\.(?:luau|lua|rbxl|rbxm|blend|fbx|glb|gltf|unity|gd|tscn)\b/i;

const KEYWORDS: ReadonlyArray<readonly [VaultArea, RegExp]> = [
  ['web', /\b(?:ui|ux|landing|sito|siti|website|web\s?app|css|layout|colore|colori|tipografia|font|responsive|frontend|front-end|tailwind|hero|pagina|animazion\w*|dark mode|accessibilit\w*|wcag|design system)\b/i],
  ['sicurezza', /\b(?:auth|autenticazion\w*|token|password|xss|csrf|sql injection|injection|owasp|sicurezza|vulnerabilit\w*|cifratur\w*|jwt|secret|segreti|cve|pentest|exploit)\b/i],
  ['agenti', /\b(?:agente|agenti|agent|llm|prompt|mcp|rag|tool[- ]?call\w*|subagent\w*|orchestrat\w*|context engineering)\b/i],
  ['ai', /\b(?:machine learning|deep learning|modello|training|fine[- ]?tun\w*|embedding\w*|neural|pytorch|tensorflow|dataset|inferenza|quantizz\w*|gguf)\b/i],
  ['giochi', /\b(?:roblox|luau|blender|unity|godot|unreal|3d|gioco|giochi|game|gameplay|mesh|texture|shader|sprite)\b/i],
  ['codice', /\b(?:codice|funzione|classe|refactor\w*|bug|test|testing|typescript|javascript|python|rust|api|database|algoritm\w*|architettur\w*|build|debug\w*|fix|errore|compil\w*|lint|powershell|script|batch|bat|cmd|cli|electron|node|windows|registro|registry|exe|app)\b/i],
];

export interface AreaInput {
  prompt: string;
  /** Files cited in the prompt or touched during the session (any path form). */
  files?: readonly string[];
  /** true when the turn may modify code: guarantees at least `codice`. */
  modifyingCode?: boolean;
}

/** Areas relevant for the turn, strongest first (keywords + file extensions). Always >= `codice` when modifying code. */
export function detectTurnAreas(input: AreaInput): VaultArea[] {
  const score = new Map<VaultArea, number>();
  const bump = (a: VaultArea, n: number) => score.set(a, (score.get(a) ?? 0) + n);
  const text = input.prompt ?? '';
  for (const [area, re] of KEYWORDS) {
    const m = text.match(new RegExp(re.source, 'gi'));
    if (m) bump(area, m.length);
  }
  const names = [...(input.files ?? []), ...(text.match(/[\w./\\-]+\.[A-Za-z0-9]{1,5}\b/g) ?? [])];
  let sawCode = false;
  for (const f of names) {
    if (GAME_EXT.test(f)) bump('giochi', 2);
    else if (WEB_EXT.test(f)) bump('web', 2);
    else if (CODE_EXT.test(f)) {
      bump('codice', 1);
      sawCode = true;
    }
  }
  if (input.modifyingCode || sawCode) bump('codice', 0.5);
  const areas = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
  if ((input.modifyingCode || sawCode) && !areas.includes('codice')) areas.push('codice');
  return areas.slice(0, 3);
}

// ---------------------------------------------------------------- stack
const EXT_STACK: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'react', '.jsx': 'react', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.vue': 'vue', '.svelte': 'svelte',
  '.py': 'python', '.cs': 'csharp', '.rs': 'rust', '.go': 'golang', '.java': 'java', '.luau': 'luau', '.lua': 'lua',
  '.ps1': 'powershell', '.psm1': 'powershell', '.bat': 'batch', '.cmd': 'batch', '.sh': 'bash',
  '.css': 'css', '.scss': 'sass', '.html': 'html', '.gd': 'godot', '.sql': 'sql',
};

/** Stack terms from file extensions (touched/cited files). */
export function stackFromFiles(files: readonly string[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const t = EXT_STACK[path.extname(f).toLowerCase()];
    if (t) out.add(t);
  }
  return [...out];
}

const KNOWN_DEPS = ['react', 'vue', 'svelte', 'next', 'vite', 'electron', 'vitest', 'jest', 'express', 'tailwindcss', 'typescript', 'playwright', 'zustand', 'angular', 'three', 'esbuild'];

/** Stack terms of the project: package.json deps, *.csproj, pyproject/requirements, Cargo.toml, go.mod. Best effort. */
export async function detectStackTerms(root: string): Promise<string[]> {
  const out = new Set<string>();
  const read = (f: string) => fsp.readFile(path.join(root, f), 'utf8').catch(() => '');
  const pkg = await read('package.json');
  if (pkg) {
    out.add('node');
    try {
      const j = JSON.parse(pkg) as Record<string, Record<string, string> | undefined>;
      const deps = { ...(j.dependencies ?? {}), ...(j.devDependencies ?? {}) };
      for (const d of KNOWN_DEPS) if (d in deps) out.add(d);
    } catch {
      /* ignore malformed package.json */
    }
  }
  if (await read('pyproject.toml') || (await read('requirements.txt'))) out.add('python');
  if (await read('Cargo.toml')) out.add('rust');
  if (await read('go.mod')) out.add('golang');
  try {
    const entries = await fsp.readdir(root);
    if (entries.some((e) => /\.(?:csproj|sln)$/i.test(e))) out.add('csharp');
    if (entries.some((e) => /\.rbxlx?$|^default\.project\.json$/i.test(e))) out.add('roblox');
  } catch {
    /* unreadable root */
  }
  return [...out];
}
