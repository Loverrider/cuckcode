import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collectWorkspaceFacts } from '../workspace-facts.mjs';
import { getAdapter, loadPresets, resolveTarget } from '../presets.mjs';
import { findBrave, openInBrave } from '../browser.mjs';
import { createSessionDir, slugify } from '../session-store.mjs';
import { makeFixtures, mkTmp } from './_helpers.mjs';

test('workspace-facts: solo basename, niente file segreti/nascosti/node_modules, segreti nel README mascherati', () => {
  const root = path.join(mkTmp(), 'progetto-demo');
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  for (const f of ['.env', '.env.local', 'server.pem', 'api.key', 'id_rsa', 'credentials.json', 'secrets.yml', '.hidden', 'app.js', 'util.py']) fs.writeFileSync(path.join(root, f), 'x');
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '2.0.0', type: 'module', scripts: { build: 'x' }, dependencies: { left: '1' } }));
  fs.writeFileSync(path.join(root, 'README.md'), `# Demo\nAPI_TOKEN=abcdef123456\n${Array(40).fill('riga').join('\n')}\nULTIMA_RIGA_NON_INCLUSA`);
  const facts = collectWorkspaceFacts(root);
  assert.ok(facts.startsWith('Workspace: progetto-demo'));
  assert.ok(!facts.includes(path.dirname(root)), 'mai il percorso completo');
  for (const hidden of ['.env', 'server.pem', 'api.key', 'id_rsa', 'credentials.json', 'secrets.yml', '.hidden', 'node_modules']) assert.ok(!facts.includes(hidden), hidden);
  assert.ok(facts.includes('src/') && facts.includes('app.js'));
  assert.match(facts, /nome=demo, versione=2\.0\.0, type=module; script: build; dipendenze: left/);
  assert.ok(!facts.includes('abcdef123456') && facts.includes('[REDACTED:env_secret]'));
  assert.ok(!facts.includes('ULTIMA_RIGA_NON_INCLUSA'), 'solo le prime 25 righe del README');
  assert.match(facts, /Linguaggi \(file\): .*JavaScript 2/);
  assert.ok(collectWorkspaceFacts(root, { maxChars: 100 }).length <= 100);
});

test('presets: default per primo, JSON rotto e adattatori senza url ignorati, resolveTarget', () => {
  const fx = makeFixtures(mkTmp());
  assert.deepEqual(loadPresets(fx.adaptersDir).map((p) => p.id), ['deepseek', 'gemini']);
  assert.deepEqual(loadPresets(path.join(fx.adaptersDir, 'nope')), []);
  assert.equal(getAdapter(fx.adaptersDir, 'universal').id, 'universal');
  assert.equal(getAdapter(fx.adaptersDir, '../manifest'), null);
  assert.equal(resolveTarget({}, fx.adaptersDir).id, 'deepseek');
  assert.equal(resolveTarget({ target: 'GEMINI' }, fx.adaptersDir).adapterId, 'gemini');
  assert.deepEqual(resolveTarget({ customUrl: 'https://Example.org/a' }, fx.adaptersDir), { id: 'custom', label: 'example.org', url: 'https://example.org/a', adapterId: 'universal' });
  assert.throws(() => resolveTarget({ customUrl: 'http://127.0.0.1:9/' }, fx.adaptersDir, {}), /locale/);
  assert.equal(resolveTarget({ customUrl: 'http://127.0.0.1:9/' }, fx.adaptersDir, { QWEN4_COMM_ALLOW_LOCAL_TARGET: '1' }).label, '127.0.0.1:9');
  assert.throws(() => resolveTarget({ customUrl: `https://a.com/${'x'.repeat(2100)}` }, fx.adaptersDir), /troppo lungo/);
  assert.throws(() => resolveTarget({ target: 'nope' }, fx.adaptersDir), /sconosciuto/);
});

test('browser: spawn senza shell con soli URL http/https, Brave cercato nei percorsi noti', () => {
  const env = { QWEN4_BRAVE_PATH: 'C:\\x\\brave.exe', ProgramFiles: 'C:\\PF' };
  assert.equal(findBrave(env, (p) => p === 'C:\\x\\brave.exe'), 'C:\\x\\brave.exe');
  assert.equal(findBrave({ ProgramFiles: 'C:\\PF' }, (p) => p.startsWith('C:\\PF')), path.join('C:\\PF', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
  assert.equal(findBrave({}, () => false), null);
  const calls = [];
  const spawnFn = (exe, args, opts) => { calls.push({ exe, args, opts }); return { unref() { calls.push('unref'); }, on() {} }; };
  openInBrave(['http://127.0.0.1:8088/communication?session=x', 'https://chat.deepseek.com/'], { spawnFn, env, existsFn: () => true });
  assert.equal(calls[0].exe, 'C:\\x\\brave.exe');
  assert.deepEqual(calls[0].args, ['http://127.0.0.1:8088/communication?session=x', 'https://chat.deepseek.com/']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls[1], 'unref');
  for (const bad of ['file:///C:/x', 'javascript:alert(1)', '--remote-debugging-port=1', 'nonurl']) {
    assert.throws(() => openInBrave([bad], { spawnFn, env, existsFn: () => true }), /URL/);
  }
  assert.throws(() => openInBrave(['https://a.com/'], { spawnFn, env: {}, existsFn: () => false }), /Brave non trovato/);
});

test('session-store: slug ASCII max 40 e cartelle uniche', () => {
  assert.equal(slugify('Cache LRU in Node.js — è facile?'), 'cache-lru-in-node-js-e-facile');
  assert.equal(slugify('!!!'), 'sessione');
  assert.ok(slugify('a'.repeat(100)).length <= 40);
  const dir = mkTmp();
  const a = createSessionDir(dir, 'Obiettivo', 1765139400000);
  const b = createSessionDir(dir, 'Obiettivo', 1765139400000);
  assert.notEqual(a.id, b.id);
  assert.match(a.id, /^\d{8}-\d{6}-obiettivo$/);
  assert.ok(fs.existsSync(b.dir));
});
