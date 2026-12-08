// Runs the vault's curated `vault-context.cjs brief <area>` script (child process, 3 s timeout), parses its JSON, caches it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { VaultArea } from '../../shared/types';
import { BRIEF_AREAS } from './areas';
import { SKIP_DIRS } from './indexer';
import { resolveInVault } from './vault-paths';

export interface ContextBrief {
  area: string;
  entrypoint: string | null;
  hardRules: string[];
  mandatoryNotes: Array<{ file: string; role: string }>;
}

/** Runs `node <script> brief <area>` and resolves with stdout. Injectable for tests. */
export type ScriptRunner = (script: string, area: string, timeoutMs: number) => Promise<string>;

export const SCRIPT_TIMEOUT_MS = 3000;
export const SCRIPT_NAME = 'vault-context.cjs';
const KNOWN_SCRIPT = 'Agentic Engineering/10 - Context Engineering & Memoria/vault-context.cjs';

export const defaultScriptRunner: ScriptRunner = (script, area, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [script, 'brief', area],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, cwd: path.dirname(script) },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });

/** Locates vault-context.cjs: known location first, then a bounded walk (depth <= 4). Returns an absolute path or null. */
export function findContextScript(vaultRoot: string): string | null {
  const known = path.join(vaultRoot, ...KNOWN_SCRIPT.split('/'));
  try {
    if (fs.statSync(known).isFile()) return known;
  } catch {
    /* fall through to the walk */
  }
  const walk = (dir: string, depth: number): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) if (e.isFile() && e.name === SCRIPT_NAME) return path.join(dir, e.name);
    if (depth >= 4) return null;
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name === '_cuckCoDe') continue;
      const r = walk(path.join(dir, e.name), depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(vaultRoot, 0);
}

export function parseBrief(stdout: string, area: string): ContextBrief | null {
  try {
    const j = JSON.parse(stdout) as Record<string, unknown>;
    const rules = Array.isArray(j.hardRules) ? j.hardRules.filter((r): r is string => typeof r === 'string' && r.trim() !== '') : [];
    const notes = Array.isArray(j.mandatoryNotes)
      ? j.mandatoryNotes.flatMap((n) => {
          const o = n as { file?: unknown; role?: unknown };
          return typeof o?.file === 'string' ? [{ file: o.file.replace(/\\/g, '/'), role: typeof o.role === 'string' ? o.role : '' }] : [];
        })
      : [];
    return { area, entrypoint: typeof j.entrypoint === 'string' ? j.entrypoint.replace(/\\/g, '/') : null, hardRules: rules, mandatoryNotes: notes };
  } catch {
    return null;
  }
}

export class ContextScript {
  private cache = new Map<string, ContextBrief | null>();

  constructor(
    private readonly run: ScriptRunner = defaultScriptRunner,
    private readonly timeoutMs: number = SCRIPT_TIMEOUT_MS,
  ) {}

  clear(): void {
    this.cache.clear();
  }

  /** Brief for `area` (cached per vault+area). null when the script is missing / fails / returns invalid JSON. */
  async brief(vaultRoot: string, scriptPath: string | null, area: VaultArea): Promise<ContextBrief | null> {
    if (!scriptPath || !(BRIEF_AREAS as readonly string[]).includes(area)) return null;
    const key = `${vaultRoot}\0${area}`;
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    let brief: ContextBrief | null = null;
    try {
      resolveInVault(vaultRoot, path.relative(vaultRoot, scriptPath)); // the script must live inside the vault (realpath-checked)
      brief = parseBrief(await this.run(scriptPath, area, this.timeoutMs), area);
    } catch {
      brief = null;
    }
    this.cache.set(key, brief);
    return brief;
  }
}
