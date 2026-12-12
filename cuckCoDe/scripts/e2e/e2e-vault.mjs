// E2E Vault Brain: real cuckCoDe app + mock llama + TEMP fixture vaults (the real vault is never written).
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]+$/, '');
const req = createRequire(ROOT + '/package.json');
const { _electron } = req('playwright-core');
const electronPath = req('electron');
const { startMockLlama } = await import(pathToFileURL(ROOT + '/scripts/mock-llama.mjs').href);

// Isolated userData profile so E2E never touches live %APPDATA%\cuckCoDe nor collides with a running instance.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cuck-vault-e2e-'));
const userDataDir = path.join(tmp, 'userData');
fs.mkdirSync(userDataDir, { recursive: true });
fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ vaultPath: '', autoGoal: false }), 'utf8');
const chatsDir = path.join(userDataDir, 'chats');
const chatDirsBefore = new Set(fs.existsSync(chatsDir) ? fs.readdirSync(chatsDir) : []);
const cleanupChats = () => {
  if (!fs.existsSync(chatsDir)) return;
  for (const d of fs.readdirSync(chatsDir)) {
    if (chatDirsBefore.has(d)) continue;
    const dir = path.join(chatsDir, d);
    const files = fs.readdirSync(dir);
    if (files.every((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('cuck-vault-e2e-'))) fs.rmSync(dir, { recursive: true, force: true });
  }
};
const ws = path.join(tmp, 'ws');
const vaultA = path.join(tmp, 'vaultA');
const vaultB = path.join(tmp, 'vaultB');
const put = (base, rel, text) => {
  const p = path.join(base, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
// workspace
fs.mkdirSync(ws, { recursive: true });
execFileSync('git', ['init', '-q', ws]);
put(ws, 'package.json', '{"name":"demo","dependencies":{"react":"19.0.0"}}\n');
put(ws, 'src/Button.tsx', 'export const Button = () => <button style={{ color: "#999" }}>Invia</button>;\n');
execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@e.x', 'add', '.']);
execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@e.x', 'commit', '-qm', 'init']);
// fixture vault A (manual notes)
put(vaultA, '00 - MOC Web.md', '# 00 - MOC Web\n\nIndice: [[Contrasto e Tipografia]], [[Layout e Spaziature]].\n');
put(vaultA, 'Web Excellence/Contrasto e Tipografia.md', '---\ntags: [web, accessibilita]\n---\n# Contrasto e Tipografia\n\n## Contrasto WCAG\nTesto normale almeno 4.5:1, testo grande 3:1. Mai grigio chiaro su bianco per i bottoni.\n\n## Tipografia\nGerarchia netta: 13px corpo, 15px titoli.\n');
put(vaultA, 'Web Excellence/Layout e Spaziature.md', '# Layout e Spaziature\n\nGriglia a 4px, bordi 1px a basso contrasto. Vedi [[Contrasto e Tipografia]].\n');
put(vaultA, 'Programmazione/Checklist - Collaudo Codice.md', '---\ntags: [checklist, codice]\n---\n# Checklist - Collaudo Codice\n\n- [ ] Build senza errori\n- [ ] Test verdi\n- [ ] Nessun warning ignorato\n');
put(vaultA, 'Progetti/Spec Demo.md', '# Spec Demo\n\nObiettivo di prova [[goal-note]] collegato a [[Layout e Spaziature]].\n\n- [ ] Prima voce\n- [ ] Seconda voce\n');
put(vaultB, 'Nota dedicata.md', '# Nota dedicata\n\nVault dedicato del progetto.\n');

const hashTree = (base) => {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== '_cuckCoDe') walk(p);
      } else out[path.relative(base, p)] = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(base);
  return out;
};
const manualBefore = JSON.stringify(hashTree(vaultA));
// Optional guard on a real vault (CUCK_REAL_VAULT); otherwise an empty temp dir, so nothing personal is hardcoded.
const realVaultCuck = path.join(process.env.CUCK_REAL_VAULT || fs.mkdtempSync(path.join(os.tmpdir(), 'cuck-e2e-realvault-')), '_cuckCoDe');
const realVaultHad = fs.existsSync(realVaultCuck);

const mock = await startMockLlama({ port: 18080 });
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};
let app;
try {
  app = await _electron.launch({ executablePath: electronPath, args: [ROOT], cwd: ROOT, env: { ...process.env, CUCK_OPEN_WORKSPACE: ws, CUCK_USER_DATA: userDataDir } });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.waitForSelector('[data-testid="toolbar"]');
  const ev = (fn, arg) => page.evaluate(fn, arg);
  const state = () => ev(() => window.cuck.agent.getState());
  const until = async (pred, ms = 30000) => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      if (await pred()) return true;
      await page.waitForTimeout(150);
    }
    return false;
  };
  const idle = async () => {
    await page.waitForTimeout(250);
    await until(async () => !(await state()).running);
  };
  const send = async (text) => {
    const input = page.locator('[data-testid="composer-input"]');
    await input.fill(text);
    await input.press('Enter');
    await page.waitForTimeout(150);
  };

  await ev((v) => window.cuck.settings.update({ serverUrl: 'http://127.0.0.1:18080', vaultPath: v, vaultAutoSaveLessons: false, vaultLosslessCompact: true }), vaultA);
  await until(async () => (await ev(() => window.cuck.vault.getInfo())).noteCount >= 5, 15000);
  const info = await ev(() => window.cuck.vault.getInfo());
  check('global vault indexed', info.source === 'global' && info.noteCount >= 5 && info.writable, `notes=${info.noteCount} links=${info.linkCount} indexMs=${info.indexMs}`);

  await send('Sistema il contrasto del bottone in src/Button.tsx seguendo [[Contrasto e Tipografia]] [[vault-search]]');
  await idle();
  const turn = await ev(() => window.cuck.vault.getTurnContext());
  const spec = turn?.injections.find((i) => i.channel === 'spec' && /Contrasto/.test(i.title));
  check('3-channel injection: [[wikilink]] in spec channel', !!spec, `areas=${turn?.areas} tokens=${turn?.totalTokens}/${turn?.budget} n=${turn?.injections.length} ms=${turn?.ms}`);
  check('injection within budget and web area detected', turn && turn.totalTokens <= turn.budget && turn.areas.includes('web'));
  const sysPrompt = JSON.stringify(mock.requests.at(-1)?.messages?.[0] ?? '');
  check('vault context reaches the system prompt', sysPrompt.includes('vault_context'));
  const msgs1 = await ev(() => window.cuck.agent.getMessages());
  check('vault_search tool ran', msgs1.some((m) => m.kind === 'tool' && m.tool === 'vault_search' && m.status === 'done'));

  // error -> fix -> lesson draft -> save (only under _cuckCoDe)
  await send('[[cmd-fail-then-fix]] compila il progetto');
  await idle();
  await until(async () => (await ev(() => window.cuck.vault.listLessons())).some((l) => l.source === 'error-fixed'), 15000);
  const lessons = await ev(() => window.cuck.vault.listLessons());
  const fixDraft = lessons.find((l) => l.source === 'error-fixed');
  check('failed->fixed creates a Fixes draft', !!fixDraft, fixDraft?.title);
  if (fixDraft) {
    const saved = await ev((id) => window.cuck.vault.saveLesson(id), fixDraft.id);
    const abs = saved.savedPath ? path.join(vaultA, saved.savedPath) : '';
    const content = abs && fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    check('lesson saved under _cuckCoDe/Fixes with error_signature', /^_cuckCoDe[\\/]Fixes[\\/]/.test(saved.savedPath || '') && content.includes('error_signature'), saved.savedPath);
  }

  // same error again -> error memory prepends the verified fix before Qwen4 sees the output
  fs.rmSync(path.join(ws, 'fixed.txt'), { force: true });
  const before = mock.requests.length;
  await send('[[cmd-fail-then-fix]] ricompila');
  await idle();
  const toolMsgs = mock.requests.slice(before).flatMap((r) => r.messages || []).filter((m) => m.role === 'tool');
  check('error memory prepends the saved fix', toolMsgs.some((m) => /Memoria errori del vault/.test(String(m.content))));

  await send('[[propose-note]] proponi una lezione');
  await idle();
  check('vault_propose_note creates a draft', (await ev(() => window.cuck.vault.listLessons())).some((l) => l.source === 'model-proposal'));

  // lossless compaction
  await send('/compact');
  await idle();
  const sessDir = path.join(vaultA, '_cuckCoDe', 'Sessions');
  const sessFiles = fs.existsSync(sessDir) ? fs.readdirSync(sessDir) : [];
  check('lossless /compact archives to _cuckCoDe/Sessions', sessFiles.length > 0, sessFiles.join(','));

  // goal from a vault note, no ticking -> manual note unchanged
  const note = path.join(vaultA, 'Progetti', 'Spec Demo.md');
  const ni = await ev((p) => window.cuck.vault.inspectNote(p), note);
  check('inspectNote: inside vault, 2 checkboxes', ni.insideVault && ni.checklistItems === 2, JSON.stringify(ni));
  await ev((p) => window.cuck.vault.goalFromNote(p, { tickInNote: false }), note);
  await until(async () => ['done', 'blocked', 'stopped', 'max_cycles'].includes((await state()).goal?.phase), 40000);
  const g1 = await state();
  check('/goal from note completes (audit)', g1.goal?.phase === 'done', `phase=${g1.goal?.phase} todos=${g1.todos.map((t) => t.title + ':' + t.status).join(',')}`);
  await idle();

  // goal from an external note with ticking ON
  const ext = put(ws, 'spec-esterna.md', fs.readFileSync(note, 'utf8'));
  await ev((p) => window.cuck.vault.goalFromNote(p, { tickInNote: true }), ext);
  await until(async () => ['done', 'blocked', 'stopped', 'max_cycles'].includes((await state()).goal?.phase) && !(await state()).running, 40000);
  const extText = fs.readFileSync(ext, 'utf8');
  check('external note ticked live (- [x] Prima voce only)', /- \[x\] Prima voce/.test(extText) && /- \[ \] Seconda voce/.test(extText));
  await idle();

  // Vault Brain panel screenshot
  await page.locator('[data-testid="panel-tab-vault"]').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: ROOT + '/artifacts/shots/e2e-vault-real.png' });

  // dedicated vault precedence via CLAUDE.md
  put(ws, 'CLAUDE.md', `# Progetto demo\n\nVault dedicato: \`${vaultB}\`\n`);
  await ev((p) => window.cuck.workspace.open(p), ws);
  await until(async () => (await ev(() => window.cuck.vault.getInfo())).source === 'dedicated', 10000);
  const infoB = await ev(() => window.cuck.vault.getInfo());
  check('dedicated vault from CLAUDE.md has precedence', infoB.source === 'dedicated' && path.resolve(infoB.path || '') === path.resolve(vaultB), `${infoB.source} from=${infoB.dedicatedFrom}`);

  check('manual notes of the vault byte-identical', JSON.stringify(hashTree(vaultA)) === manualBefore);
  check('real vault not written (_cuckCoDe absent as before)', fs.existsSync(realVaultCuck) === realVaultHad);
  check('no renderer console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('e2e crashed', false, String(e).slice(0, 400));
} finally {
  if (app) await app.close().catch(() => {});
  await mock.close();
  cleanupChats();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`E2E VAULT: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
