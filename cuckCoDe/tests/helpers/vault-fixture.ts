// Temporary fixture vaults under os.tmpdir() (the real vault is never written by tests).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS } from '../../src/main/services/settings-store';
import { vaultApprovalKey } from '../../src/main/vault/vault-paths';
import { VaultService, type VaultServiceOptions } from '../../src/main/vault/vault-service';
import type { Settings, VaultEvent } from '../../src/shared/types';
import { makeTempDir, removeDir } from './harness';

export const SCRIPT_REL = 'Agentic Engineering/10 - Context Engineering & Memoria/vault-context.cjs';

/** A tiny but real vault-context.cjs: `node vault-context.cjs brief <area>` -> JSON like the curated one. */
const SCRIPT_SRC = `
const area = process.argv[3];
if (process.argv[2] !== 'brief') { process.exit(2); }
if (area === 'ai') { setTimeout(() => {}, 60000); }
else {
  const rules = {
    web: ['Anti-Slop: vietati viola indaco lavanda (#6366f1) come accento.', 'Contrasto WCAG AA: 4.5:1 per il testo.', 'Tipografia: massimo 2 famiglie di font.'],
    codice: ['Test prima del fix: riproduci il bug con un test che fallisce.', 'Mai catturare errori in silenzio.'],
  };
  console.log(JSON.stringify({
    vault: 'fixture', area, entrypoint: 'Web Excellence/00 - MOC Web.md',
    mandatoryNotes: [{ file: 'Web Excellence/Contrasto Colori.md', role: 'contrasto' }],
    hardRules: rules[area] || [],
    skills: [],
  }));
}
`;

const NOTES: Record<string, string> = {
  'Web Excellence/00 - MOC Web.md': `---
title: MOC Web Excellence
tags: [moc, web]
---
# MOC Web Excellence
Mappa delle note web: [[Contrasto Colori]], [[Tipografia Editoriale]], [[Atlante Anti-Slop]].
`,
  'Web Excellence/Contrasto Colori.md': `---
title: Contrasto Colori
aliases: [Contrasto, WCAG AA]
tags: [accessibilita]
---
# Contrasto Colori
Il contrasto tra testo e sfondo deve rispettare il rapporto 4.5:1 secondo WCAG. Controlla sempre il contrasto dei colori.

## Pulsanti
I pulsanti primari richiedono un contrasto elevato e un'area touch di almeno 44px.
`,
  'Web Excellence/Tipografia Editoriale.md': `# Tipografia Editoriale
La tipografia usa una scala modulare, massimo due font e interlinea 1.5 nel corpo del testo.
`,
  'Web Excellence/Atlante Anti-Slop.md': `# Atlante Anti-Slop
Gli archetipi anti-slop vietano viola e indaco. Vedi anche [[Contrasto Colori#Pulsanti]] e [[contrasto|il contrasto]].
`,
  'Frontend Design/Le 9 House Rules.md': `# Le 9 House Rules
Nove regole non negoziabili per ogni interfaccia: gerarchia, spazio bianco, coerenza.
`,
  'Programmazione/Gestione Errori TypeScript.md': `# Gestione Errori TypeScript
Quando il compilatore segnala TS2322 il tipo string non è assegnabile al tipo number: correggi la annotazione di tipo.

## Soluzione
Converti il valore con Number() oppure cambia il tipo dichiarato.

Vedi [[Pre-Flight Verification Checklist]].
`,
  'Programmazione/Pre-Flight Verification Checklist.md': `# Pre-Flight Verification Checklist
- [ ] Eseguire i test automatici
- [ ] Controllare la build di produzione
- [x] Linter senza warning
`,
  'Programmazione/Piano Rilascio.canvas': JSON.stringify(
    {
      nodes: [
        { id: 'a', type: 'text', x: 0, y: 0, width: 200, height: 100, text: '# Piano rilascio\n- [ ] Scrivere changelog\n- [ ] Taggare la versione' },
        { id: 'b', type: 'file', x: 300, y: 0, width: 200, height: 100, file: 'Programmazione/Gestione Errori TypeScript.md' },
      ],
      edges: [],
    },
    null,
    '\t',
  ),
  'Cybersecurity/Autenticazione JWT.md': `# Autenticazione JWT
Il token JWT ha scadenza breve, refresh con rotazione e segreti fuori dal repository (OWASP).
`,
  'Agentic Engineering/MOC Agenti.md': `# MOC Agenti
Note sugli agenti: [[Prompt di Sistema]].
`,
  'Agentic Engineering/Prompt di Sistema.md': `# Prompt di Sistema
Un prompt di sistema per agenti LLM definisce ruolo, regole e formato dei tool.
`,
  'Sviluppo giochi/Roblox Luau Basi.md': `# Roblox Luau Basi
Script Luau per Roblox Studio: servizi, eventi e replicazione.
`,
  '.trash/Cestino.md': '# Cestino\nnota nel cestino da ignorare\n',
  '.obsidian/app.md': '# Config\nfile di configurazione da ignorare\n',
};

export interface FixtureVault {
  root: string;
  cleanup(): void;
  write(rel: string, content: string): string;
  read(rel: string): string;
  exists(rel: string): boolean;
}

export function createFixtureVault(extra: Record<string, string> = {}): FixtureVault {
  const root = path.join(makeTempDir('cuck-vault'), 'demo-vault');
  const write = (rel: string, content: string): string => {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return abs;
  };
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries({ ...NOTES, [SCRIPT_REL]: SCRIPT_SRC, ...extra })) write(rel, content);
  return {
    root,
    cleanup: () => removeDir(path.dirname(root)),
    write,
    read: (rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8'),
    exists: (rel) => fs.existsSync(path.join(root, ...rel.split('/'))),
  };
}

/** sha1 of every file outside _cuckCoDe/: manual notes must stay byte-identical. */
export function manualSnapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (r !== '_cuckCoDe') walk(path.join(dir, e.name), r);
      } else out[r] = createHash('sha1').update(fs.readFileSync(path.join(dir, e.name))).digest('hex');
    }
  };
  walk(root, '');
  return out;
}

export interface TestVault {
  vault: VaultService;
  events: VaultEvent[];
  settings: Settings;
}

/** A selected VaultService over `vaultRoot` (no fs.watch, settings are a mutable object). */
export async function makeVaultService(
  vaultRoot: string,
  overrides: Partial<Settings> = {},
  workspace: { root: string | null; mainWorktree: string | null } = { root: null, mainWorktree: null },
  extra: Partial<VaultServiceOptions> = {},
): Promise<TestVault> {
  // Context script on + vaultRoot approved by default (the opt-in the user gives in the UI); tests override to exercise the gate.
  const approved = vaultApprovalKey(vaultRoot);
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    vaultPath: vaultRoot,
    vaultEnabled: true,
    vaultByProject: {},
    vaultUseContextScript: true,
    vaultContextScriptApproved: approved ? [approved] : [],
    ...overrides,
  };
  const events: VaultEvent[] = [];
  const vault = new VaultService({
    getSettings: () => settings,
    getWorkspace: () => workspace,
    updateSettings: (patch) => Object.assign(settings, patch),
    emit: (e) => events.push(e),
    watch: false,
    ...extra,
  });
  await vault.select();
  return { vault, events, settings };
}
