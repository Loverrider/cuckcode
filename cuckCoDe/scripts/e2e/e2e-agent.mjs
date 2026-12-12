// End-to-end: real cuckCoDe app (main+preload+renderer) driving the agent against the mock llama-server.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]+$/, '');
const req = createRequire(ROOT + '/package.json');
const { _electron } = req('playwright-core');
const electronPath = req('electron');
const { startMockLlama } = await import(pathToFileURL(ROOT + '/scripts/mock-llama.mjs').href);

// Isolated userData profile so E2E never touches live %APPDATA%\cuckCoDe nor the real Obsidian vault.
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuck-e2e-ud-'));
fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ vaultEnabled: false, vaultPath: '', autoGoal: false }), 'utf8');
// Optional guard on a real vault (CUCK_REAL_VAULT); otherwise an empty temp dir, so the check is trivially true and nothing personal is hardcoded.
const realVaultRoot = process.env.CUCK_REAL_VAULT || fs.mkdtempSync(path.join(os.tmpdir(), 'cuck-e2e-realvault-'));
const realVaultSessionsDir = path.join(realVaultRoot, '_cuckCoDe', 'Sessions');
const realVaultSessionsBefore = new Set(fs.existsSync(realVaultSessionsDir) ? fs.readdirSync(realVaultSessionsDir) : []);
const chatsDir = path.join(userDataDir, 'chats');
const chatDirsBefore = new Set(fs.existsSync(chatsDir) ? fs.readdirSync(chatsDir) : []);
const cleanupChats = () => {
  if (!fs.existsSync(chatsDir)) return;
  for (const d of fs.readdirSync(chatsDir)) {
    if (chatDirsBefore.has(d)) continue;
    const dir = path.join(chatsDir, d);
    const files = fs.readdirSync(dir);
    if (files.every((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('cuck-e2e-'))) fs.rmSync(dir, { recursive: true, force: true });
  }
};
const chatFiles = () => (fs.existsSync(chatsDir) ? fs.readdirSync(chatsDir).filter((d) => !chatDirsBefore.has(d)).flatMap((d) => fs.readdirSync(path.join(chatsDir, d))) : []);
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cuck-e2e-'));
const g = (...a) => execFileSync('git', ['-C', ws, '-c', 'user.name=t', '-c', 'user.email=t@e.x', ...a]);
execFileSync('git', ['init', '-q', ws]);
fs.writeFileSync(path.join(ws, 'README.md'), '# demo\n');
g('add', '.');
g('commit', '-qm', 'init');

const mock = await startMockLlama({ port: 18080 });
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};
let app;
try {
  app = await _electron.launch({ executablePath: electronPath, args: [ROOT], cwd: ROOT, env: { ...process.env, CUCK_OPEN_WORKSPACE: ws, CUCK_USER_DATA: userDataDir, CUCK_WEB_MOCK: '1' } });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.waitForSelector('[data-testid="toolbar"]');
  const state = () => page.evaluate(() => window.cuck.agent.getState());
  const msgs = () => page.evaluate(() => window.cuck.agent.getMessages());
  const until = async (pred, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await pred()) return true; await page.waitForTimeout(150); } return false; };
  const idle = async () => { await page.waitForTimeout(200); await until(async () => !(await state()).running); };
  const send = async (text) => {
    const before = (await msgs()).length;
    const input = page.locator('[data-testid="composer-input"]');
    await input.fill(text);
    const t0 = Date.now();
    await input.press('Enter');
    if (/^\/(auto|think|save|resume|compact|clear)\b/.test(text)) {
      await page.waitForTimeout(400);
      return;
    }
    await page
      .waitForFunction(async (n) => (await window.cuck.agent.getMessages()).length > n, before, { timeout: 5000, polling: 50 })
      .then(() => console.log(`      started in ${Date.now() - t0} ms: ${text.slice(0, 30)}`))
      .catch(() => console.log(`      NOT started within 5 s: ${text.slice(0, 30)} (input now: ${JSON.stringify(text)})`));
  };

  await page.evaluate(() => window.cuck.settings.update({ serverUrl: 'http://127.0.0.1:18080' }));
  await page.waitForFunction(() => /Online/.test(document.querySelector('[data-testid="server-status"]')?.textContent || ''), null, { timeout: 15000 });
  check('toolbar shows server Online (mock)', true);

  // 0. v3 defaults: coding mode, deep thinking always on, auto-approve on
  const s0 = await state();
  check('defaults: mode code, thinking on, auto-approve on', s0.mode === 'code' && s0.thinkActive === true && s0.autoApprove === true, `mode=${s0.mode} think=${s0.think}/${s0.thinkActive} auto=${s0.autoApprove}`);

  // 1. native tool call runs without approval (auto-approve default), thinking ON in the request
  const reqBefore = mock.requests.length;
  await send('[[native-tool]] crea un file di prova');
  await idle();
  check('auto-approve: native.txt written without approval card', fs.existsSync(path.join(ws, 'native.txt')) && (await page.locator('[data-testid="approval-card"]').count()) === 0);
  const firstReq = mock.requests[reqBefore] ?? {};
  check('generation request has thinking ON', firstReq.chat_template_kwargs?.enable_thinking === true && firstReq.temperature === 1.0, `kwargs=${JSON.stringify(firstReq.chat_template_kwargs)} temp=${firstReq.temperature}`);

  const beforeLongTurn = (await msgs()).length;
  await send('[[long-turn]]');
  await idle();
  const longTurn = (await msgs()).slice(beforeLongTurn);
  check('one user message completes 45 tool rounds', longTurn.filter((m) => m.kind === 'user').length === 1 &&
    longTurn.filter((m) => m.kind === 'tool' && m.status === 'done').length === 45 &&
    longTurn.at(-1)?.text === '45 round completati');

  // 1b. with auto-approve OFF a mutating command waits for the approval card; rejected -> it never runs.
  // Policy (user, 11/12/2026): the agent has NO command filter; approval depends only on auto-approve. Never run a real
  // destructive command in a test: with no filter it would really execute (an old check here launched "format C: /q").
  await page.evaluate(() => window.cuck.agent.setAutoApprove(false));
  await send('[[cmd:Set-Content -Path approval-probe.txt -Value x]] crea il file di prova');
  await page.waitForSelector('[data-testid="approval-card"]', { timeout: 15000 }).then(
    () => check('approval card shown for a command when auto-approve is off', true),
    () => check('approval card shown for a command when auto-approve is off', false),
  );
  await page.getByRole('button', { name: /Rifiuta/ }).first().click().catch(() => {});
  await idle();
  const probeTool = (await msgs()).filter((m) => m.kind === 'tool').at(-1);
  check('rejected command did not run', probeTool?.status === 'rejected' && !fs.existsSync(path.join(ws, 'approval-probe.txt')), `status=${probeTool?.status}`);
  await page.evaluate(() => window.cuck.agent.setAutoApprove(true));

  // 2. changes panel sees the new file
  await page.locator('[data-testid="panel-tab-changes"]').click();
  await page.waitForSelector('[data-testid="change-row"]:has-text("native.txt")', { timeout: 8000 }).then(
    () => check('Modifiche lists native.txt', true),
    () => check('Modifiche lists native.txt', false),
  );

  // 3. fallback <tool_call> + XML form (auto-approve is the default; /auto is retired and must not reach the model)
  const reqRetired = mock.requests.length;
  await send('/auto on');
  const sRet = await state();
  check('retired /auto: no model call, auto-approve still on', mock.requests.length === reqRetired && sRet.autoApprove === true && !sRet.running);
  await send('[[fallback-tool]] prova fallback');
  await idle();
  check('fallback <tool_call> parsed -> fallback.txt', fs.existsSync(path.join(ws, 'fallback.txt')));
  await send('[[xml-tool]] prova xml');
  await idle();
  check('Qwen XML tool call parsed -> xml.txt', fs.existsSync(path.join(ws, 'xml.txt')));
  await send('[[bad-json]] prova json rotto');
  await idle();
  check('malformed JSON auto-retried -> retry.txt', fs.existsSync(path.join(ws, 'retry.txt')));

  // 5. /plan is a one-shot read-only command: no writes, plan ready, back to coding afterwards
  await send('/plan [[write:plan.txt]] pianifica');
  await idle();
  const s5 = await state();
  check('/plan blocks writes and returns to code', !fs.existsSync(path.join(ws, 'plan.txt')) && s5.planReady === true && s5.mode === 'code' && !s5.activeCommand, `mode=${s5.mode} planReady=${s5.planReady} active=${s5.activeCommand}`);

  // 5b. web_search works in read-only /ask mode without approval and wraps results as untrusted data
  await send('/ask [[web-search]] cerca documentazione vitest');
  await idle();
  const webTool = (await msgs()).filter((m) => m.kind === 'tool' && m.tool === 'web_search').at(-1);
  check('web_search runs in /ask mode (read tier) with untrusted framing', webTool?.status === 'done' && /CONTENUTO WEB ESTERNO NON FIDATO/.test(webTool?.output || ''), `status=${webTool?.status}`);

  // 6. /goal with mandatory audit
  await send('/goal [[goal]] crea goal.txt e verificalo');
  await until(async () => (await state()).goal?.phase === 'done', 40000);
  const s6 = await state();
  const auditSeen = (await msgs()).some((m) => m.kind === 'system' && /audit/i.test(m.text)) || mock.requests.some((r) => JSON.stringify(r).includes('AUDIT OBBLIGATORIO'));
  check('/goal reaches done after audit', s6.goal?.phase === 'done' && auditSeen && fs.existsSync(path.join(ws, 'goal.txt')), `phase=${s6.goal?.phase} todos=${s6.todos.length} audit=${auditSeen}`);
  const banner = await page.locator('[data-testid="goal-banner"]').textContent().catch(() => '');
  check('goal banner shows completion', /Completat/i.test(banner || ''), (banner || '').slice(0, 80));

  // 7. context meter + compaction
  await send('/compact');
  await idle();
  const s7 = await state();
  check('/compact increments compactions', s7.context.compactions >= 1, `pct=${s7.context.pct} compactions=${s7.context.compactions}`);
  const bd = s7.context.breakdown;
  check('context exposes threshold + breakdown', typeof s7.context.threshold === 'number' && !!bd && bd.system > 0, JSON.stringify({ threshold: s7.context.threshold, bd }));

  // 8. clickable context: popover with "Compatta ora"
  await page.locator('[data-testid="context-button"]').click();
  await page.waitForSelector('[data-testid="context-popover"]', { timeout: 5000 }).then(
    () => check('context button opens the popover', true),
    () => check('context button opens the popover', false),
  );
  check('popover offers Compatta ora', (await page.locator('[data-testid="context-popover"]').getByRole('button', { name: /Compatta ora/ }).count()) === 1);
  await page.keyboard.press('Escape');

  // 9. chats auto-save locally, new chat, reopen restores messages
  await page.waitForTimeout(800); // > 400 ms auto-save debounce
  const chatA = await page.evaluate(() => window.cuck.projects.getActiveChat());
  const msgCountA = (await msgs()).length;
  check('active chat auto-saved to disk', !!chatA?.persisted && chatFiles().some((f) => f.startsWith(chatA.chatId)), `chat=${chatA?.chatId} files=${chatFiles().length}`);
  const listA = await page.evaluate((r) => window.cuck.projects.listChats(r), chatA.projectRoot);
  const titleA = listA.find((c) => c.id === chatA.chatId)?.title ?? '';
  check('chat title from first message, no markers', titleA.length > 0 && titleA.length <= 60 && !titleA.includes('[['), JSON.stringify(titleA));
  check('sidebar lists the project and the chat', (await page.locator('[data-testid="project-row"]').count()) >= 1 && (await page.locator('[data-testid="chat-row"]').count()) >= 1);
  check('no save button anywhere', (await page.getByRole('button', { name: /^Salva( chat| sessione)?$/ }).count()) === 0);

  await page.locator('[data-testid="new-chat"]').first().click();
  await until(async () => (await page.evaluate(() => window.cuck.projects.getActiveChat()))?.chatId !== chatA.chatId, 5000);
  const chatB = await page.evaluate(() => window.cuck.projects.getActiveChat());
  check('Nuova chat: empty and not yet written', chatB.chatId !== chatA.chatId && !chatB.persisted && (await msgs()).length === 0 && !chatFiles().some((f) => f.startsWith(chatB.chatId)));

  await page.locator('[data-testid="chat-row"]', { hasText: titleA.slice(0, 20) }).first().click();
  await until(async () => (await page.evaluate(() => window.cuck.projects.getActiveChat()))?.chatId === chatA.chatId, 5000);
  check('reopening the chat restores its messages', (await msgs()).length === msgCountA, `${(await msgs()).length}/${msgCountA}`);

  // 10. switching chat while the agent runs is refused
  await send('[[slow]] operazione lenta');
  await until(async () => (await state()).running, 5000);
  const switchErr = await page.evaluate((r) => window.cuck.projects.newChat(r).then(() => '', (e) => String(e?.message ?? e)), chatA.projectRoot);
  check('chat switch refused while running', /Ferma l.agente/.test(switchErr), switchErr.slice(0, 80));
  await page.evaluate(() => window.cuck.agent.stop());
  await idle();

  await page.screenshot({ path: ROOT + '/artifacts/shots/e2e-agent-real.png' });
  const dump = (await msgs()).map((m) => `${m.kind}${m.kind === 'tool' ? `:${m.tool}:${m.status}` : ''} | ${(m.text ?? m.title ?? '').replace(/\s+/g, ' ').slice(0, 110)}`);
  fs.writeFileSync(ROOT + '/artifacts/e2e-messages.txt', dump.join('\n'));
  const realVaultSessionsAfter = fs.existsSync(realVaultSessionsDir) ? fs.readdirSync(realVaultSessionsDir) : [];
  check('real vault untouched', realVaultSessionsAfter.every((f) => realVaultSessionsBefore.has(f)));
  check('no renderer console errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (e) {
  check('e2e crashed', false, String(e).slice(0, 300));
} finally {
  if (app) await app.close().catch(() => {});
  await mock.close();
  cleanupChats();
  fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`E2E: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
