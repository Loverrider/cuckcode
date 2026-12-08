// Visual gate: launches Electron via Playwright, screenshots light/dark at 1440x900 and 1100x720,
// checks horizontal overflow + console errors + Layout v3 structure (ARCHITECTURE.md §8.4),
// writes artifacts/shots/00_contact_sheet.png + report.json.
// Usage: node scripts/visual-gate.mjs            (mock UI via scripts/preview-main.cjs, needs `npm run build:renderer`)
//        node scripts/visual-gate.mjs --real     (real app main, needs `npm run build`)
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const real = process.argv.includes('--real');
const mode = real ? 'real' : 'mock';
const outDir = path.resolve('artifacts', 'shots');
fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(outDir)) if (f.startsWith(`${mode}-`)) fs.rmSync(path.join(outDir, f));

const app = await electron.launch({
  executablePath: electronPath,
  args: [real ? '.' : 'scripts/preview-main.cjs'],
  env: { ...process.env, CUCK_E2E: '1' },
  timeout: 60000,
});
const page = await app.firstWindow();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('pageerror', (e) => errors.push(String(e)));
await page.waitForSelector('[data-testid="toolbar"]', { timeout: 30000 });

function overflowProbe() {
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const describe = (el) => {
    const id = el.getAttribute('data-testid');
    const cls = typeof el.className === 'string' ? el.className.split(' ').slice(0, 2).join('.') : '';
    return `${el.tagName.toLowerCase()}${id ? `[${id}]` : ''}${cls ? `.${cls}` : ''}`;
  };
  const pageOverflow =
    document.documentElement.scrollWidth > vw + 1 || document.documentElement.scrollHeight > vh + 1;
  const offenders = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right <= vw + 1 && r.left >= -1) continue;
    let a = el.parentElement;
    let clipped = false;
    while (a && a !== document.body) {
      const cs = getComputedStyle(a);
      if (cs.overflowX !== 'visible') {
        const ar = a.getBoundingClientRect();
        if (ar.right <= vw + 1 && ar.left >= -1) {
          clipped = true;
          break;
        }
      }
      a = a.parentElement;
    }
    if (!clipped) offenders.push(describe(el));
    if (offenders.length >= 10) break;
  }
  const textOverflow = [];
  for (const el of document.querySelectorAll('button, [role="tab"], label, h1, h2, h3, p, div, span')) {
    const cs = getComputedStyle(el);
    if (cs.display.startsWith('inline') && cs.display !== 'inline-block' && cs.display !== 'inline-flex') continue;
    if (cs.overflowX !== 'visible' || el.clientWidth === 0) continue;
    if (el.scrollWidth > el.clientWidth + 2 && el.children.length === 0) textOverflow.push(describe(el));
    if (textOverflow.length >= 10) break;
  }
  return { pageOverflow, offenders, textOverflow };
}

const sizes = [
  [1440, 900],
  [1100, 720],
];
const panels = [
  ['changes', 'panel-tab-changes'],
  ['editor', 'panel-tab-editor'],
  ['vault', 'panel-tab-vault'],
];
const results = [];
const structure = [];
const check = (name, ok) => structure.push({ name, ok: Boolean(ok) });

// Editor shot: open a file from the Editor tab's file tree (expanding folders only when collapsed).
async function openDemoFile() {
  const tree = page.locator('[data-testid="right-panel"] [data-testid="file-tree"]');
  await tree.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  for (const name of ['src', 'auth']) {
    const dir = tree.getByRole('treeitem', { name, exact: true }).first();
    if ((await dir.count()) && (await dir.getAttribute('aria-expanded')) === 'false') await dir.click();
    await page.waitForTimeout(150);
  }
  const file = tree.getByRole('treeitem', { name: 'session.ts', exact: true }).first();
  if (await file.count()) await file.click();
}

// Drawer shot: run one command once so the terminal drawer shows real output.
async function seedTerminal() {
  if (await page.locator('.term-out .t-stdout').count()) return;
  const input = page.locator('input[aria-label="Comando PowerShell"]');
  if (!(await input.count())) return;
  await input.fill('git status');
  await input.press('Enter');
  await page.waitForTimeout(900);
}
for (const [w, h] of sizes) {
  await app.evaluate(({ BrowserWindow }, [cw, ch]) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(cw, ch);
  }, [w, h]);
  await page.waitForTimeout(500);
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(300);
    for (const [pname, tid] of panels) {
      if (w !== 1440 && pname !== 'changes') continue;
      const tab = page.locator(`[data-testid="${tid}"]`);
      if (await tab.count()) await tab.first().click();
      await page.waitForTimeout(250);
      const drawerToggle = page.locator('[data-testid="drawer-toggle"]');
      const withDrawer = pname === 'editor' && w === 1440;
      if (withDrawer) {
        await drawerToggle.click();
        await openDemoFile();
        await seedTerminal();
        await page.waitForTimeout(300);
      }
      if (pname === 'changes') {
        const row = page.locator('[data-testid="change-row"]').first();
        if (await row.count()) await row.click();
      }
      await page.waitForTimeout(400);
      const tag = `${theme} ${w}x${h} ${pname}`;
      const withContextPop = pname === 'changes' && w === 1440;
      if (pname === 'changes') {
        check(`${tag}: no mode-pill`, (await page.locator('[data-testid="mode-pill"]').count()) === 0);
        check(`${tag}: no think-control`, (await page.locator('[data-testid="think-control"]').count()) === 0);
        check(`${tag}: new-chat present`, (await page.locator('[data-testid="sidebar"] [data-testid="new-chat"]').count()) >= 1);
        check(`${tag}: new-project present`, (await page.locator('[data-testid="sidebar"] [data-testid="new-project"]').count()) >= 1);
        check(`${tag}: context-button present`, (await page.locator('[data-testid="chat"] [data-testid="context-button"]').count()) >= 1);
        check(`${tag}: beast-mode present`, (await page.locator('[data-testid="toolbar"] [data-testid="beast-mode"]').count()) === 1);
        check(`${tag}: server-status present`, (await page.locator('[data-testid="toolbar"] [data-testid="server-status"]').count()) >= 1);
        check(`${tag}: no file-tree in sidebar`, (await page.locator('[data-testid="sidebar"] [data-testid="file-tree"]').count()) === 0);
        if (!real) {
          check(`${tag}: project-row >= 3`, (await page.locator('[data-testid="sidebar"] [data-testid="project-row"]').count()) >= 3);
          check(`${tag}: chat-row >= 6`, (await page.locator('[data-testid="sidebar"] [data-testid="chat-row"]').count()) >= 6);
          check(`${tag}: tool-diff in chat`, (await page.locator('[data-testid="chat"] [data-testid="tool-diff"]').count()) >= 1);
          check(`${tag}: web-tool-badge in chat`, (await page.locator('[data-testid="chat"] [data-testid="web-tool-badge"]').count()) >= 1);
        }
        check(`${tag}: drawer closed by default`, !(await page.locator('[data-testid="drawer"]').isVisible()));
        check(`${tag}: no terminal/log tab in right panel`, !(await page.locator('[data-testid="panel-tab-terminal"], [data-testid="panel-tab-logs"]').count()));
        if (withContextPop) {
          await page.locator('[data-testid="context-button"]').click();
          await page.waitForTimeout(200);
          check(`${tag}: context-popover visible`, await page.locator('[data-testid="context-popover"]').isVisible());
        }
      }
      if (pname === 'editor') {
        check(`${tag}: file-tree in editor tab`, (await page.locator('[data-testid="right-panel"] [data-testid="file-tree"] [role="treeitem"]').count()) >= 1);
      }
      if (pname === 'vault') {
        check(`${tag}: vault-panel visible`, await page.locator('[data-testid="vault-panel"]').isVisible());
        if (!real) {
          // demo data only exists in the browser mock
          check(`${tag}: 6 vault pills`, (await page.locator('[data-testid="vault-pill"]').count()) === 6);
          check(`${tag}: lesson cards`, (await page.locator('[data-testid="lesson-card"]').count()) >= 2);
        }
      }
      if (withDrawer) check(`${tag}: drawer visible with terminal`, await page.locator('[data-testid="drawer"] .term-out').isVisible());
      const probe = await page.evaluate(overflowProbe);
      const file = `${mode}-${theme}-${w}x${h}-${pname}.png`;
      await page.screenshot({ path: path.join(outDir, file) });
      results.push({ file, theme, size: `${w}x${h}`, panel: pname, ...probe });
      if (withContextPop) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(150);
      }
      if (withDrawer) await drawerToggle.click();
    }
    if (!real && w === 1440) {
      // Dedicated recall palette shots: [[ Vault wikilink menu and / slash command menu (light & dark).
      const input = page.locator('[data-testid="composer-input"]');
      await page.locator('[data-testid="panel-tab-changes"]').click();
      await page.waitForTimeout(150);

      await page.locator('[data-testid="wikilink-trigger"]').click();
      await page.waitForSelector('[data-testid="wikilink-menu"]', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(250);
      check(`${theme} 1440x900 wikilink: wikilink-menu visible`, await page.locator('[data-testid="wikilink-menu"]').isVisible());
      const wikiProbe = await page.evaluate(overflowProbe);
      const wikiFile = `${mode}-${theme}-1440x900-wikilink.png`;
      await page.screenshot({ path: path.join(outDir, wikiFile) });
      results.push({ file: wikiFile, theme, size: '1440x900', panel: 'wikilink', ...wikiProbe });
      await page.keyboard.press('Escape');
      await input.fill('');
      await page.waitForTimeout(150);

      await input.fill('/');
      await page.waitForSelector('[data-testid="slash-menu"]', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(200);
      check(`${theme} 1440x900 slash: slash-menu visible`, await page.locator('[data-testid="slash-menu"]').isVisible());
      const slashProbe = await page.evaluate(overflowProbe);
      const slashFile = `${mode}-${theme}-1440x900-slash.png`;
      await page.screenshot({ path: path.join(outDir, slashFile) });
      results.push({ file: slashFile, theme, size: '1440x900', panel: 'slash', ...slashProbe });
      await page.keyboard.press('Escape');

      // Mid-message recall behavioral checks (light pass is sufficient).
      if (theme === 'light') {
        await input.fill('crea una pagina /pl');
        await page.waitForSelector('[data-testid="slash-menu"]', { timeout: 3000 }).catch(() => {});
        check('mid-message /pl opens slash-menu', await page.locator('[data-testid="slash-menu"]').isVisible());
        await input.press('Enter');
        await page.waitForTimeout(100);
        check('mid-message /pl completion preserves prefix', (await input.inputValue()) === 'crea una pagina /plan ');

        await input.fill('vedi https://example.com/pl');
        await page.waitForTimeout(150);
        check('URL path does not open slash-menu', (await page.locator('[data-testid="slash-menu"]').count()) === 0);

        await input.fill('leggi [[Le 9 House Rules]] e [[Con');
        await page.waitForSelector('[data-testid="wikilink-menu"]', { timeout: 3000 }).catch(() => {});
        check('mid-message second [[ opens wikilink-menu', await page.locator('[data-testid="wikilink-menu"]').isVisible());
        await input.press('Enter');
        await page.waitForTimeout(100);
        const wikiVal = await input.inputValue();
        check('mid-message [[ completion preserves prefix', wikiVal.startsWith('leggi [[Le 9 House Rules]] e [[') && wikiVal.endsWith(']] '));
      }
      await input.fill('');
      await page.waitForTimeout(150);

      // Beast mode sheet (mock only: the real button would list real processes and the AI would be called).
      await page.locator('[data-testid="beast-mode"]').click();
      await page.waitForSelector('[data-testid="beast-sheet"] .beast-row', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(250);
      check(`${theme} 1440x900 beast: sheet list visible`, await page.locator('[data-testid="beast-sheet"] .beast-row').first().isVisible());
      check(`${theme} 1440x900 beast: close pre-checked, keep unchecked`, (await page.locator('[data-testid="beast-sheet"] input:checked').count()) === 6 && (await page.locator('[data-testid="beast-sheet"] input:not(:checked)').count()) === 3);
      const beastProbe = await page.evaluate(overflowProbe);
      const beastFile = `beast-sheet-${theme}.png`;
      await page.screenshot({ path: path.join(outDir, beastFile) });
      results.push({ file: beastFile, theme, size: '1440x900', panel: 'beast-sheet', ...beastProbe });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
    }
  }
}

// Contact sheet: offscreen window renders a 2-column grid of the shots.
const cells = results
  .map(
    (r) =>
      `<figure><img src="${r.file}"><figcaption>${r.file}${r.pageOverflow || r.offenders.length ? ' — OVERFLOW' : ''}</figcaption></figure>`,
  )
  .join('');
const sheetHtml = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:10px;background:#888;font:12px Segoe UI,sans-serif;display:grid;grid-template-columns:720px 720px;gap:10px}
figure{margin:0;background:#fff}img{width:720px;display:block}figcaption{padding:3px 6px}</style>${cells}`;
const sheetPath = path.join(outDir, `${mode}-contact.html`);
fs.writeFileSync(sheetPath, sheetHtml);
// Screenshot the sheet through Playwright (fullPage): an offscreen BrowserWindow is capped to the screen height.
const [sheetPage] = await Promise.all([
  app.waitForEvent('window'),
  app.evaluate(({ BrowserWindow }, file) => {
    const win = new BrowserWindow({ show: false, width: 1470, height: 900 });
    win.loadFile(file);
    win.showInactive(); // hidden windows never paint, so Playwright screenshots would hang
  }, sheetPath),
]);
await sheetPage.waitForLoadState('load');
await sheetPage.waitForTimeout(500);
await sheetPage.screenshot({
  path: path.join(outDir, mode === 'mock' ? '00_contact_sheet.png' : '00_contact_sheet_real.png'),
  fullPage: true,
});

await app.close();
const failed = results.filter((r) => r.pageOverflow || r.offenders.length > 0);
const badStructure = structure.filter((c) => !c.ok);
const report = { mode, ok: failed.length === 0 && errors.length === 0 && badStructure.length === 0, errors, structure, results };
fs.writeFileSync(path.join(outDir, `${mode}-report.json`), JSON.stringify(report, null, 2));
console.log(`visual gate (${mode}): ${results.length} shots, overflow in ${failed.length}, console errors ${errors.length}`);
for (const c of badStructure) console.log(`  STRUCTURE ${c.name}`);
for (const f of failed) console.log(`  OVERFLOW ${f.file}: page=${f.pageOverflow} ${f.offenders.join(', ')}`);
for (const r of results) if (r.textOverflow.length) console.log(`  text-clip ${r.file}: ${r.textOverflow.join(', ')}`);
for (const e of errors.slice(0, 10)) console.log(`  console: ${e.slice(0, 200)}`);
process.exit(report.ok ? 0 : 1);
