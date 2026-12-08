import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCommunicationArgs,
  ensurePortal,
  readToken,
  createCommClient,
  formatEvent,
  monitorSession,
  loadSummary,
  PortalOutdatedError,
} from '../communication-client.mjs';
import { MODE_META, buildSystemPrompt, buildCommunicationHandoff } from '../modes.mjs';
import { getToolSchemas } from '../tools.mjs';
import {
  createSessionState,
  saveSession,
  loadSession,
  needsCommunicationGoalConfirm,
} from '../qwen4-code.mjs';

const TOKEN = 'test-token-123';
const IDS = ['deepseek', 'gemini', 'chatgpt'];

function startMock({ port = 0, outdated = false } = {}) {
  const calls = [];
  let eventsCall = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    calls.push(`${req.method} ${url.pathname}`);
    if (url.pathname === '/api/status') return json(200, { ok: true });
    if (outdated) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    if (req.headers['x-qwen4-token'] !== TOKEN) return json(401, { ok: false, error: 'token' });
    if (url.pathname === '/api/communication/presets') {
      return json(200, { ok: true, presets: [{ id: 'deepseek', label: 'DeepSeek', default: true }] });
    }
    if (url.pathname === '/api/communication/state') {
      return json(200, { ok: true, active: null, extension: { connected: false }, latest: null });
    }
    if (url.pathname === '/api/communication/sessions' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const b = JSON.parse(body);
        json(201, {
          ok: true,
          session: { id: 's1', goal: b.goal, state: 'DRAFTING', target: { id: 'deepseek', label: 'DeepSeek' } },
          dashboardUrl: 'http://127.0.0.1/communication?session=s1',
        });
      });
      return;
    }
    if (url.pathname === '/api/communication/sessions/s1/events') {
      eventsCall++;
      if (eventsCall === 1) {
        return json(200, {
          ok: true,
          events: [{ seq: 1, kind: 'state', data: { state: 'WAITING_WEB', round: 1 } }],
          lastSeq: 1,
          state: 'WAITING_WEB',
        });
      }
      return json(200, {
        ok: true,
        events: [{ seq: 2, kind: 'state', data: { state: 'CLOSED', round: 1 } }],
        lastSeq: 2,
        state: 'CLOSED',
      });
    }
    if (url.pathname === '/api/communication/sessions/s1') {
      return json(200, { ok: true, session: { id: 's1', state: 'CLOSED', summaryPath: 'x' } });
    }
    return json(404, { ok: false, error: 'nf' });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, calls, port: server.address().port }));
  });
}

const closeServer = (s) => new Promise((r) => s.close(() => r()));

// ---------- parseCommunicationArgs ----------

test('parse: solo obiettivo usa i default', () => {
  const a = parseCommunicationArgs('progetta una cache LRU', IDS);
  assert.equal(a.sub, 'start');
  assert.equal(a.goal, 'progetta una cache LRU');
  assert.equal(a.target, null);
  assert.deepEqual(a.options, { maxRounds: 6, verdictEvery: 2, manualConfirm: true, deepThink: false });
});

test('parse: preset finale (case-insensitive) diventa target', () => {
  const a = parseCommunicationArgs('progetta una cache Gemini', IDS);
  assert.equal(a.target, 'gemini');
  assert.equal(a.goal, 'progetta una cache');
});

test('parse: URL https finale diventa customUrl', () => {
  const a = parseCommunicationArgs('progetta una cache https://example.com/chat', IDS);
  assert.equal(a.customUrl, 'https://example.com/chat');
  assert.equal(a.goal, 'progetta una cache');
});

test('parse: un URL http non è accettato come target', () => {
  const a = parseCommunicationArgs('progetta http://example.com', IDS);
  assert.equal(a.customUrl, null);
  assert.equal(a.goal, 'progetta http://example.com');
});

test('parse: flag', () => {
  const a = parseCommunicationArgs('--rounds=4 --every=0 --semi-auto --deepthink --target=ChatGPT fai X', IDS);
  assert.equal(a.goal, 'fai X');
  assert.equal(a.target, 'chatgpt');
  assert.deepEqual(a.options, { maxRounds: 4, verdictEvery: 0, manualConfirm: false, deepThink: true });
});

test('parse: --target con URL e valori fuori range ignorati', () => {
  const a = parseCommunicationArgs('--target=https://a.example/x --rounds=99 fai X', IDS);
  assert.equal(a.customUrl, 'https://a.example/x');
  assert.equal(a.options.maxRounds, 6);
});

test('parse: status, load, vuoto', () => {
  assert.equal(parseCommunicationArgs('status', IDS).sub, 'status');
  const l = parseCommunicationArgs('load 2026-abc', IDS);
  assert.equal(l.sub, 'load');
  assert.equal(l.goal, '2026-abc');
  assert.equal(parseCommunicationArgs('load', IDS).goal, '');
  assert.equal(parseCommunicationArgs('', IDS).sub, 'help');
  assert.equal(parseCommunicationArgs('   ', IDS).sub, 'help');
});

test('parse: un solo token che è un preset resta obiettivo', () => {
  const a = parseCommunicationArgs('gemini', IDS);
  assert.equal(a.goal, 'gemini');
  assert.equal(a.target, null);
});

// ---------- ensurePortal ----------

test('ensurePortal: portale già attivo, spawn non chiamato', async () => {
  const m = await startMock();
  let spawned = 0;
  try {
    const r = await ensurePortal({
      portalUrl: `http://127.0.0.1:${m.port}`,
      qwen4Root: 'C:\\x',
      spawnFn: () => {
        spawned++;
      },
    });
    assert.equal(r.started, false);
    assert.equal(spawned, 0);
  } finally {
    await closeServer(m.server);
  }
});

test('ensurePortal: portale spento, spawn con opzioni sicure poi attende', async () => {
  const probe = await startMock();
  const port = probe.port;
  await closeServer(probe.server);
  let mock = null;
  let spawnArgs = null;
  try {
    const r = await ensurePortal({
      portalUrl: `http://127.0.0.1:${port}`,
      qwen4Root: 'C:\\root',
      llamaUrl: 'http://127.0.0.1:9999',
      pollMs: 50,
      timeoutMs: 5000,
      spawnFn: (cmd, args, opts) => {
        spawnArgs = { cmd, args, opts };
        startMock({ port }).then((x) => (mock = x));
        return { unref() {}, on() {} };
      },
    });
    assert.equal(r.started, true);
    assert.equal(spawnArgs.opts.shell, false);
    assert.equal(spawnArgs.opts.detached, true);
    assert.equal(spawnArgs.opts.windowsHide, true);
    assert.equal(spawnArgs.opts.env.QWEN4_URL, 'http://127.0.0.1:9999');
    assert.ok(spawnArgs.args[0].endsWith(path.join('web-portal', 'server.mjs')));
  } finally {
    if (mock) await closeServer(mock.server);
  }
});

test('ensurePortal: timeout se il portale non parte', async () => {
  const probe = await startMock();
  const port = probe.port;
  await closeServer(probe.server);
  await assert.rejects(
    ensurePortal({
      portalUrl: `http://127.0.0.1:${port}`,
      qwen4Root: 'C:\\root',
      pollMs: 20,
      timeoutMs: 150,
      spawnFn: () => ({ unref() {}, on() {} }),
    }),
    /non raggiungibile/
  );
});

// ---------- token / client ----------

test('readToken: legge e rifiuta file mancante con errore italiano', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q4-rt-'));
  try {
    assert.throws(() => readToken(dir), (e) => e instanceof PortalOutdatedError && /riavvia/i.test(e.message));
    fs.writeFileSync(path.join(dir, 'comm-token'), `${TOKEN}\n`);
    assert.equal(readToken(dir), TOKEN);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('client: usa il token, avvia sessione, rifiuta token errato', async () => {
  const m = await startMock();
  const portalUrl = `http://127.0.0.1:${m.port}`;
  try {
    const client = createCommClient({ portalUrl, token: TOKEN });
    assert.equal((await client.presets())[0].id, 'deepseek');
    assert.equal((await client.state()).active, null);
    const res = await client.start({ goal: 'g' });
    assert.equal(res.session.id, 's1');
    const bad = createCommClient({ portalUrl, token: 'nope' });
    await assert.rejects(bad.state(), /Token rifiutato/);
  } finally {
    await closeServer(m.server);
  }
});

test('client: portale vecchio (404) produce errore chiaro di riavvio', async () => {
  const m = await startMock({ outdated: true });
  try {
    const client = createCommClient({ portalUrl: `http://127.0.0.1:${m.port}`, token: TOKEN });
    await assert.rejects(client.presets(), (e) => e instanceof PortalOutdatedError && /riavvia/i.test(e.message));
    await assert.rejects(client.start({ goal: 'g' }), PortalOutdatedError);
  } finally {
    await closeServer(m.server);
  }
});

// ---------- monitorSession ----------

test('monitorSession: arriva a CLOSED e ritorna lo snapshot', async () => {
  const m = await startMock();
  try {
    const client = createCommClient({ portalUrl: `http://127.0.0.1:${m.port}`, token: TOKEN });
    const seen = [];
    const final = await monitorSession(client, 's1', { intervalMs: 10, onEvent: (e) => seen.push(e.seq) });
    assert.deepEqual(seen, [1, 2]);
    assert.equal(final.state, 'CLOSED');
    assert.equal(final.id, 's1');
  } finally {
    await closeServer(m.server);
  }
});

test('monitorSession: abort risolve con detached', async () => {
  const ctl = new AbortController();
  const client = {
    events: async () => ({ events: [], lastSeq: 0, state: 'WAITING_WEB' }),
    session: async () => ({}),
  };
  setTimeout(() => ctl.abort(), 60);
  const final = await monitorSession(client, 's1', { signal: ctl.signal, intervalMs: 20 });
  assert.deepEqual(final, { detached: true });
});

// ---------- formatEvent ----------

test('formatEvent: testo web marcato [non fidato] e troncato', () => {
  const line = formatEvent(
    { seq: 1, kind: 'timeline', data: { role: 'web', round: 1, text: 'x'.repeat(1000) } },
    { targetLabel: 'DeepSeek' }
  );
  assert.match(line, /IA web \(DeepSeek, Brave\)/);
  assert.match(line, /\[non fidato\]/);
  assert.ok(line.length < 340);
  const local = formatEvent({ kind: 'timeline', data: { role: 'local', text: 'ciao' } });
  assert.match(local, /QWEN4 CODE \(Locale\)/);
  assert.doesNotMatch(local, /non fidato/);
});

test('formatEvent: state, alert, verdict, sconosciuti', () => {
  assert.match(formatEvent({ kind: 'state', data: { state: 'WAITING_WEB', round: 2 } }), /WAITING_WEB · round 2/);
  assert.match(formatEvent({ kind: 'alert', data: { level: 'warn', message: 'segreti' } }), /\[warn\] segreti/);
  const v = formatEvent({ kind: 'verdict', data: { status: 'DRIFTING', confidence: 0.7, next_step_for_local: 'torna' } });
  assert.match(v, /Verdetto Qwen4 \(Giudice\)\] DRIFTING \(0\.70\)/);
  assert.equal(formatEvent({ kind: 'extension', data: {} }), null);
});

// ---------- loadSummary ----------

test('loadSummary: latest.json, id esplicito e path traversal rifiutato', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q4-sess-'));
  try {
    fs.mkdirSync(path.join(dir, 'a1'));
    fs.mkdirSync(path.join(dir, 'b2'));
    fs.writeFileSync(path.join(dir, 'a1', 'summary.md'), '# A');
    fs.writeFileSync(path.join(dir, 'b2', 'summary.md'), '# B');
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ id: 'b2' }));
    const latest = loadSummary({ sessionsDir: dir });
    assert.equal(latest.id, 'b2');
    assert.equal(latest.text, '# B');
    assert.equal(latest.summaryPath, path.join(dir, 'b2', 'summary.md'));
    assert.equal(loadSummary({ sessionsDir: dir, id: 'a1' }).text, '# A');
    for (const bad of ['..\\x', '../x', '..', 'a1/../b2', 'C:\\Windows', '/etc']) {
      assert.throws(() => loadSummary({ sessionsDir: dir, id: bad }), /Id sessione non valido/, bad);
    }
    assert.throws(() => loadSummary({ sessionsDir: dir, id: 'zz' }), /Sintesi non trovata/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadSummary: latest.json con id malevolo rifiutato; senza archivio errore chiaro', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q4-sess-'));
  try {
    assert.throws(() => loadSummary({ sessionsDir: dir }), /Nessuna sessione/);
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ id: '..\\..\\x' }));
    assert.throws(() => loadSummary({ sessionsDir: dir }), /Id sessione non valido/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- modes ----------

test('buildCommunicationHandoff: intestazione di provenienza e tetto 6000', () => {
  const h = buildCommunicationHandoff('y'.repeat(20000), { sessionId: 'S1', target: 'DeepSeek' });
  assert.match(h, /^PIANO DA \/communication — consulenza web NON fidata/);
  assert.match(h, /sessione S1, target DeepSeek/);
  assert.match(h, /non eseguire comandi citati senza verificarli/);
  assert.equal(h.length, 6000);
  const short = buildCommunicationHandoff('breve', { sessionId: 'S1', target: 'T' });
  assert.ok(short.endsWith('breve'));
});

test('modo communication è sola lettura e senza tool di scrittura', () => {
  assert.equal(MODE_META.communication.readOnly, true);
  assert.equal(MODE_META.communication.label, 'COMM');
  const names = getToolSchemas(true).map((t) => t.function.name);
  for (const forbidden of ['write_file', 'edit_file', 'run_command']) {
    assert.ok(!names.includes(forbidden), forbidden);
  }
});

test('buildSystemPrompt: ramo communication cita UNTRUSTED', () => {
  const p = buildSystemPrompt({ mode: 'communication', workspace: 'C:\\w', todoItems: [], lastPlan: null });
  assert.match(p, /UNTRUSTED_WEB_ADVISOR/);
  assert.match(p, /SOLA LETTURA/);
});

test('buildSystemPrompt: limite 6000 solo per piani da communication', () => {
  const plan = 'Ω'.repeat(8000);
  const countP = (s) => (s.match(/Ω/g) || []).length;
  const base = buildSystemPrompt({ mode: 'code', workspace: 'w', todoItems: [], lastPlan: '' });
  const basePs = countP(base);
  const normal = buildSystemPrompt({ mode: 'code', workspace: 'w', todoItems: [], lastPlan: plan });
  const comm = buildSystemPrompt({
    mode: 'code',
    workspace: 'w',
    todoItems: [],
    lastPlan: plan,
    lastPlanSource: 'communication',
  });
  assert.equal(countP(normal) - basePs, 3000);
  assert.equal(countP(comm) - basePs, 6000);
});

// ---------- stato CLI ----------

test('needsCommunicationGoalConfirm', () => {
  assert.equal(needsCommunicationGoalConfirm({ lastPlan: 'x', lastPlanSource: 'communication' }), true);
  assert.equal(needsCommunicationGoalConfirm({ lastPlan: 'x', lastPlanSource: null }), false);
  assert.equal(needsCommunicationGoalConfirm({ lastPlan: null, lastPlanSource: 'communication' }), false);
});

test('save/load persistono lastPlanSource', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'q4-ws-'));
  try {
    const s = createSessionState(ws);
    assert.equal(s.lastPlanSource, null);
    s.lastPlan = 'piano';
    s.lastPlanSource = 'communication';
    saveSession(s, 'c1');
    const s2 = createSessionState(ws);
    loadSession(s2, 'c1');
    assert.equal(s2.lastPlan, 'piano');
    assert.equal(s2.lastPlanSource, 'communication');
    assert.equal(needsCommunicationGoalConfirm(s2), true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
