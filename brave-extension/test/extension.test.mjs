import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const readJson = (p) => JSON.parse(read(p));

const ctx = vm.createContext({});
vm.runInContext(read('lib/adapter-core.js'), ctx, { filename: 'adapter-core.js' });
const Core = ctx.Qwen4AdapterCore;

const adaptersDir = join(ROOT, 'adapters');
const adapterFiles = readdirSync(adaptersDir).filter((f) => f.endsWith('.json')).sort();
const adapters = adapterFiles.map((f) => readJson('adapters/' + f));
const presets = adapters.filter((a) => a.id !== 'universal');
const deepseek = adapters.find((a) => a.id === 'deepseek');

const CFG = { quietMs: 2500, quietMsDeepThink: 8000, startTimeoutMs: 45000, timeoutMs: 240000, timeoutMsDeepThink: 900000 };
const mk = (extra = {}) => Core.createCompletionTracker({ ...CFG, now: 0, baselineText: 'old answer', baselineCount: 1, ...extra });
const view = (r) => JSON.parse(JSON.stringify(r)); // detach from the vm realm

describe('core loads', () => {
  test('exposes the API on globalThis', () => {
    for (const k of ['createCompletionTracker', 'matchesBusy', 'detectHumanCheck', 'isHashedClass',
      'buildSelectorFromPath', 'validateAdapter', 'truncate']) {
      assert.equal(typeof Core[k], 'function', k);
    }
  });
});

describe('completion tracker (PROTOCOL 9.1)', () => {
  test('no start -> waiting, then NO_START after startTimeoutMs', () => {
    const t = mk();
    assert.equal(t.observe({ now: 1000, text: 'old answer', assistantCount: 1 }).status, 'waiting');
    assert.equal(t.observe({ now: 44999, text: 'old answer', assistantCount: 1 }).status, 'waiting');
    const r = view(t.observe({ now: 45000, text: 'old answer', assistantCount: 1 }));
    assert.equal(r.status, 'error');
    assert.equal(r.code, 'NO_START');
  });

  test('start is detected by count increase, stop visible, or changed text', () => {
    assert.equal(mk().observe({ now: 10, text: 'old answer', assistantCount: 2 }).status, 'started');
    assert.equal(mk().observe({ now: 10, text: 'old answer', assistantCount: 1, stopVisible: true }).status, 'started');
    assert.equal(mk().observe({ now: 10, text: 'new', assistantCount: 1 }).status, 'started');
  });

  test('stop visible + growing text is never done', () => {
    const t = mk();
    let text = '';
    for (let i = 1; i <= 40; i++) {
      text += 'word ';
      const r = t.observe({ now: i * 1000, text, assistantCount: 2, stopVisible: true });
      assert.equal(r.status, 'started', 'iteration ' + i);
    }
  });

  test('BROKEN stop selector (never visible) + stable text -> done only after quietMs', () => {
    const t = mk();
    assert.equal(t.observe({ now: 1000, text: 'answer part', assistantCount: 2 }).status, 'started');
    assert.equal(t.observe({ now: 2000, text: 'answer part', assistantCount: 2 }).status, 'started');
    assert.equal(t.observe({ now: 3499, text: 'answer part', assistantCount: 2 }).status, 'started');
    const r = view(t.observe({ now: 3500, text: 'answer part', assistantCount: 2 }));
    assert.equal(r.status, 'done');
    assert.equal(r.completedBy, 'stop-gone+stable');
  });

  test('stop stuck visible + action bar + stable -> action-bar+stable', () => {
    const t = mk();
    const o = { text: 'final text', assistantCount: 2, stopVisible: true, actionBarVisible: true };
    assert.equal(t.observe({ now: 1000, ...o }).status, 'started');
    assert.equal(t.observe({ now: 3000, ...o }).status, 'started');
    const r = view(t.observe({ now: 3500, ...o }));
    assert.equal(r.status, 'done');
    assert.equal(r.completedBy, 'action-bar+stable');
  });

  test('stop stuck visible and no action bar -> never done by quorum', () => {
    const t = mk();
    const o = { text: 'final text', assistantCount: 2, stopVisible: true, actionBarVisible: false };
    t.observe({ now: 1000, ...o });
    assert.equal(t.observe({ now: 100000, ...o }).status, 'started');
  });

  test('empty answer text while reasoning grows -> not done', () => {
    const t = mk({ deepThink: true });
    for (let i = 1; i <= 30; i++) {
      const r = t.observe({ now: i * 1000, text: '', assistantCount: 2, stopVisible: false, reasoningDetected: true });
      assert.equal(r.status, 'started');
    }
  });

  test('text equal to the baseline with no new message never counts as stable', () => {
    const t = mk();
    t.observe({ now: 100, text: 'old answer', assistantCount: 1, stopVisible: true });
    // stop selector broken afterwards: the OLD answer must not be delivered
    assert.equal(t.observe({ now: 50000, text: 'old answer', assistantCount: 1, stopVisible: false }).status, 'started');
  });

  test('DeepThink flag uses quietMsDeepThink', () => {
    const t = mk({ deepThink: true });
    t.observe({ now: 1000, text: 'ans', assistantCount: 2 });
    assert.equal(t.observe({ now: 5000, text: 'ans', assistantCount: 2 }).status, 'started'); // 4 s > quietMs, < 8 s
    assert.equal(t.observe({ now: 8999, text: 'ans', assistantCount: 2 }).status, 'started');
    assert.equal(t.observe({ now: 9000, text: 'ans', assistantCount: 2 }).status, 'done');
  });

  test('reasoning detected mid-turn switches to quietMsDeepThink', () => {
    const t = mk();
    t.observe({ now: 1000, text: 'ans', assistantCount: 2, reasoningDetected: true });
    assert.equal(t.observe({ now: 4000, text: 'ans', assistantCount: 2, reasoningDetected: true }).status, 'started');
    assert.equal(t.observe({ now: 9000, text: 'ans', assistantCount: 2, reasoningDetected: true }).status, 'done');
  });

  test('timeout -> TIMEOUT with partialChars (normal)', () => {
    const t = mk();
    t.observe({ now: 1000, text: 'partial', assistantCount: 2, stopVisible: true });
    assert.equal(t.observe({ now: 239999, text: 'partial', assistantCount: 2, stopVisible: true }).status, 'started');
    const r = view(t.observe({ now: 240000, text: 'partial', assistantCount: 2, stopVisible: true }));
    assert.equal(r.status, 'error');
    assert.equal(r.code, 'TIMEOUT');
    assert.equal(r.partialChars, 7);
  });

  test('timeout uses timeoutMsDeepThink for DeepThink', () => {
    const t = mk({ deepThink: true });
    t.observe({ now: 1000, text: 'x', assistantCount: 2, stopVisible: true });
    assert.equal(t.observe({ now: 300000, text: 'xy', assistantCount: 2, stopVisible: true }).status, 'started');
    const r = view(t.observe({ now: 900000, text: 'xyz', assistantCount: 2, stopVisible: true }));
    assert.equal(r.code, 'TIMEOUT');
    assert.equal(r.partialChars, 3);
  });

  test('a text change resets stability', () => {
    const t = mk();
    t.observe({ now: 1000, text: 'a', assistantCount: 2 });
    assert.equal(t.observe({ now: 3000, text: 'ab', assistantCount: 2 }).status, 'started');
    assert.equal(t.observe({ now: 5000, text: 'ab', assistantCount: 2 }).status, 'started'); // only 2 s since change
    assert.equal(t.observe({ now: 5500, text: 'ab', assistantCount: 2 }).status, 'done');
  });

  test('result is terminal and pause/resume freezes the clock', () => {
    const t = mk();
    t.observe({ now: 1000, text: 'a', assistantCount: 2 });
    t.pause(2000);
    assert.equal(t.observe({ now: 500000, text: 'a', assistantCount: 2 }).status, 'started'); // paused: no timeout
    t.resume(502000); // 500 s paused
    assert.equal(t.observe({ now: 502500, text: 'a', assistantCount: 2 }).status, 'started'); // quiet window restarts
    assert.equal(t.observe({ now: 503500, text: 'a', assistantCount: 2 }).status, 'done');
    assert.equal(t.observe({ now: 600000, text: 'zzz', assistantCount: 9 }).status, 'done');
  });
});

describe('matchesBusy', () => {
  test('English and Chinese notices', () => {
    assert.equal(Core.matchesBusy('The server is busy. Please try again later.', deepseek), true);
    assert.equal(Core.matchesBusy('the SERVER IS BUSY', deepseek), true);
    assert.equal(Core.matchesBusy('服务器繁忙，请稍后再试。', deepseek), true);
  });
  test('negatives', () => {
    assert.equal(Core.matchesBusy('Here is the answer about caching.', deepseek), false);
    assert.equal(Core.matchesBusy('', deepseek), false);
    assert.equal(Core.matchesBusy(null, deepseek), false);
    assert.equal(Core.matchesBusy('x'.repeat(5000) + ' The server is busy', deepseek), false); // long real answer quoting it
  });
  test('falls back to default patterns without an adapter', () => {
    assert.equal(Core.matchesBusy('服务器繁忙', null), true);
  });
});

describe('detectHumanCheck', () => {
  const d = (o) => view(Core.detectHumanCheck({ path: '/a/chat/s/1', title: 'DeepSeek', ...o }, deepseek));
  test('login path', () => {
    assert.deepEqual(d({ path: '/sign_in' }), { waiting: true, reason: 'login' });
  });
  test('password field and login selector', () => {
    assert.deepEqual(d({ passwordFieldFound: true }), { waiting: true, reason: 'login' });
    assert.deepEqual(d({ loginSelectorFound: true }), { waiting: true, reason: 'login' });
  });
  test('Cloudflare title and iframe', () => {
    assert.deepEqual(d({ title: 'Just a moment...' }), { waiting: true, reason: 'cloudflare' });
    assert.deepEqual(d({ challengeSelectorFound: true }), { waiting: true, reason: 'cloudflare' });
  });
  test('captcha', () => {
    assert.deepEqual(d({ path: '/sorry/index' }), { waiting: true, reason: 'captcha' });
    assert.deepEqual(d({ captchaSelectorFound: true }), { waiting: true, reason: 'captcha' });
  });
  test('normal page', () => {
    assert.deepEqual(d({}), { waiting: false, reason: null });
  });
});

describe('isHashedClass', () => {
  for (const c of ['_3f2a1', 'css-1x2y3z', 'e1675d8b', 'sc-AbCdE', 'a1B2c3D4e5f6', 'Button_root__3xK9a', 'jsx-123456']) {
    test('hashed: ' + c, () => assert.equal(Core.isHashedClass(c), true));
  }
  for (const c of ['ds-markdown', 'markdown', 'ql-editor', 'ds-scroll-area', 'html5', 'col-md-6', 'ReactMarkdown', 'prose', '']) {
    test('stable: ' + JSON.stringify(c), () => assert.equal(Core.isHashedClass(c), false));
  }
});

describe('buildSelectorFromPath', () => {
  const body = { tag: 'body', nth: 1, siblings: 1 };
  const build = (p, o) => Core.buildSelectorFromPath(p, o);

  test('prefers a stable id on the target', () => {
    assert.equal(build([body, { tag: 'div', nth: 2, siblings: 3 }, { tag: 'textarea', id: 'chat-input', nth: 1, siblings: 1 }]), '#chat-input');
  });
  test('prefers data-testid over aria-label', () => {
    assert.equal(build([body, { tag: 'button', testid: 'send-button', ariaLabel: 'Send', nth: 1, siblings: 1 }]), '[data-testid="send-button"]');
  });
  test('uses aria-label, role and placeholder in that order', () => {
    assert.equal(build([body, { tag: 'button', ariaLabel: 'Send message' }]), 'button[aria-label="Send message"]');
    assert.equal(build([body, { tag: 'div', role: 'textbox', placeholder: 'x' }]), 'div[role="textbox"]');
    assert.equal(build([body, { tag: 'textarea', placeholder: 'Message DeepSeek' }]), 'textarea[placeholder="Message DeepSeek"]');
  });
  test('skips hashed ids and classes, falls back to nth-of-type from the nearest stable ancestor', () => {
    const sel = build([
      body,
      { tag: 'div', id: 'root', nth: 1, siblings: 1 },
      { tag: 'div', classes: ['_3f2a1', 'css-1x2y3z'], nth: 2, siblings: 3 },
      { tag: 'div', classes: ['e1675d8b'], nth: 1, siblings: 2 }
    ]);
    assert.equal(sel, '#root > div:nth-of-type(2) > div:nth-of-type(1)');
    assert.ok(!/_3f2a1|css-|e1675d8b/.test(sel));
  });
  test('uses a stable semantic class on the target', () => {
    assert.equal(build([body, { tag: 'div', classes: ['_x9y8z7', 'ds-markdown', 'flex'], nth: 4, siblings: 6 }]), 'div.ds-markdown');
  });
  test('generalizeLast drops nth-of-type and a message-specific id on the last segment', () => {
    const path = [
      body,
      { tag: 'div', testid: 'conversation', nth: 1, siblings: 1 },
      { tag: 'div', id: 'msg-77', nth: 5, siblings: 9 },
      { tag: 'p', nth: 3, siblings: 4 }
    ];
    assert.equal(build(path), '#msg-77 > p:nth-of-type(3)');
    assert.equal(build(path, { generalizeLast: true }), '#msg-77 > p');
    // the generalized last segment must not use a message-specific id either
    const own = [body, { tag: 'div', testid: 'conversation' }, { tag: 'div', id: 'msg-77', nth: 5, siblings: 9 }];
    assert.equal(build(own, { generalizeLast: true }), '[data-testid="conversation"] > div');
  });
  test('empty path', () => assert.equal(build([]), ''));
});

describe('validateAdapter / truncate / match patterns', () => {
  test('every adapters/*.json passes validateAdapter', () => {
    assert.equal(adapterFiles.length, 7);
    for (const [i, a] of adapters.entries()) {
      const errs = view(Core.validateAdapter(a));
      assert.equal(errs.length, 0, adapterFiles[i] + ': ' + errs.join('; '));
    }
  });
  test('exactly one default and it is deepseek', () => {
    const defaults = adapters.filter((a) => a.default === true).map((a) => a.id);
    assert.deepEqual(defaults, ['deepseek']);
  });
  test('presets are the six contract ids; universal has no url/matches', () => {
    assert.deepEqual(presets.map((a) => a.id).sort(), [...Core.PRESET_IDS].sort());
    const u = adapters.find((a) => a.id === 'universal');
    assert.equal(u.url, undefined);
    assert.equal(u.matches, undefined);
    for (const g of presets) assert.ok(['web', 'google'].includes(g.group));
    for (const id of ['gemini', 'aistudio', 'google-ai-mode']) assert.equal(adapters.find((a) => a.id === id).group, 'google');
  });
  test('rejects malformed adapters', () => {
    const bad = JSON.parse(JSON.stringify(deepseek));
    bad.writer = 'magic';
    bad.matches = ['http://chat.deepseek.com/*'];
    bad.selectors.input = [];
    bad.selectors.sendButton = ['@bogus-token'];
    delete bad.completion;
    const errs = Core.validateAdapter(bad);
    assert.ok(errs.length >= 5, errs.join('; '));
    assert.ok(Core.validateAdapter(null).length > 0);
    const uni = JSON.parse(JSON.stringify(adapters.find((a) => a.id === 'universal')));
    uni.url = 'https://x.example/';
    assert.ok(Core.validateAdapter(uni).some((e) => /url/.test(e)));
  });
  test('truncate caps at 200 000 and never splits a surrogate pair', () => {
    assert.equal(Core.truncate('abc', 10), 'abc');
    assert.equal(Core.truncate('a'.repeat(250000)).length, 200000);
    assert.equal(Core.truncate('ab😀cd', 3), 'ab');
    assert.equal(Core.truncate(null, 5), '');
  });
  test('matchesUrl', () => {
    assert.equal(Core.matchesUrl(['https://chat.deepseek.com/*'], 'https://chat.deepseek.com/a/chat/s/1#x'), true);
    assert.equal(Core.matchesUrl(['https://chat.deepseek.com/*'], 'https://evil.example/chat.deepseek.com/'), false);
    assert.equal(Core.matchesUrl(['https://chat.deepseek.com/*'], 'http://chat.deepseek.com/'), false);
    assert.equal(Core.matchesUrl(['https://*.example.com/*'], 'https://a.example.com/x'), true);
  });
});

describe('manifest', () => {
  const m = readJson('manifest.json');
  const mv3Id = (keyB64) => {
    const hex = createHash('sha256').update(Buffer.from(keyB64, 'base64')).digest('hex').slice(0, 32);
    return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  };
  const presetMatches = [...new Set(presets.flatMap((a) => a.matches))].sort();

  test('MV3 basics', () => {
    assert.equal(m.manifest_version, 3);
    assert.equal(m.name, 'QWEN4 Communication Bridge');
    assert.equal(m.version, '1.0.0');
    assert.equal(m.background.service_worker, 'background.js');
    assert.equal(m.action.default_popup, 'popup.html');
    assert.deepEqual([...m.permissions].sort(), ['alarms', 'scripting', 'storage', 'tabs']);
    assert.deepEqual(m.optional_host_permissions, ['https://*/*']);
  });
  test('key derives the extension id fablaanljdmbalbpcgdidkhkapkgmced', () => {
    assert.equal(typeof m.key, 'string');
    assert.equal(mv3Id(m.key), 'fablaanljdmbalbpcgdidkhkapkgmced');
  });
  test('host_permissions cover every preset match and the local portal', () => {
    for (const p of presetMatches) assert.ok(m.host_permissions.includes(p), p);
    assert.ok(m.host_permissions.includes('http://127.0.0.1:8088/*'));
    assert.ok(m.host_permissions.includes('http://localhost:8088/*'));
    assert.equal(m.host_permissions.length, presetMatches.length + 2);
  });
  test('content scripts: preset matches (exactly) and dashboard pairing', () => {
    const cs = m.content_scripts;
    assert.equal(cs.length, 2);
    assert.deepEqual([...cs[0].matches].sort(), presetMatches);
    assert.deepEqual(cs[0].js, ['lib/adapter-core.js', 'content/bridge.js']);
    assert.equal(cs[0].run_at, 'document_idle');
    assert.deepEqual([...cs[1].matches].sort(), ['http://127.0.0.1:8088/communication*', 'http://localhost:8088/communication*']);
    assert.deepEqual(cs[1].js, ['content/dashboard-pair.js']);
  });
  test('no <all_urls> or wildcard hosts anywhere in the manifest', () => {
    const all = JSON.stringify(m);
    assert.ok(!all.includes('<all_urls>'));
    for (const p of [...m.host_permissions, ...m.content_scripts.flatMap((c) => c.matches)]) {
      assert.ok(!/^\*:\/\//.test(p) && !/^https?:\/\/\*\//.test(p), p);
    }
  });
  test('no eval / new Function / remote script / innerHTML in extension sources', () => {
    for (const f of ['background.js', 'popup.js', 'content/bridge.js', 'content/dashboard-pair.js', 'lib/adapter-core.js']) {
      const src = read(f);
      assert.ok(!/\beval\s*\(|new Function\s*\(|\.innerHTML\s*=|insertAdjacentHTML/.test(src), f);
    }
    assert.ok(!/<script[^>]+src=["']https?:/i.test(read('popup.html')));
  });
});

describe('store packaging', () => {
  test('pack-store removes "key", keeps other manifest fields, ships referenced files', async () => {
    const { packStore } = await import('../scripts/pack-store.mjs');
    const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const tmp = mkdtempSync(join(tmpdir(), 'qwen4-pack-'));
    try {
      const out = packStore(join(tmp, 'pkg'));
      const packed = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
      const dev = readJson('manifest.json');
      assert.ok(dev.key, 'dev manifest keeps its key');
      assert.ok(!('key' in packed));
      const { key, ...rest } = dev;
      assert.deepEqual(packed, rest);
      const refs = [packed.background.service_worker, ...packed.content_scripts.flatMap((c) => c.js || [])];
      if (packed.action?.default_popup) refs.push(packed.action.default_popup);
      for (const f of refs) assert.ok(existsSync(join(out, f)), f);
      assert.ok(!existsSync(join(out, 'test')) && !existsSync(join(out, 'scripts')));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
