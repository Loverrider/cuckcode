// HTTP API, cruscotto statico e server WebSocket di /communication (PROTOCOL.md §2, §3, §5).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, createOrchestrator } from './orchestrator.mjs';
import { generateToken, guardUpgrade, loadExtensionOrigin, tokenEquals } from './security.mjs';
import { loadPresets } from './presets.mjs';
import { openInBrave } from './browser.mjs';
import { handleUpgrade as wsHandleUpgrade, rejectUpgrade } from './ws.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QWEN_ROOT = path.resolve(HERE, '..', '..');
const BODY_LIMIT = 1024 * 1024;
const TOKEN_PLACEHOLDER = '__QWEN4_COMM_TOKEN__';
const EXT_MESSAGE_TYPES = new Set(['ext.state', 'prompt.accepted', 'answer.progress', 'answer.final', 'answer.error', 'probe.result', 'picker.result']);
const STATIC_FILES = {
  '/communication': ['index.html', 'text/html; charset=utf-8'],
  '/communication/': ['index.html', 'text/html; charset=utf-8'],
  '/communication/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/communication/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const DASHBOARD_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export function isCommunicationPath(pathname) {
  return pathname === '/communication' || pathname.startsWith('/communication/') || pathname.startsWith('/api/communication');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new ApiError(400, 'Corpo della richiesta troppo grande (max 1 MiB)');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new ApiError(400, 'Corpo della richiesta troppo grande (max 1 MiB)');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not object');
    return data;
  } catch {
    throw new ApiError(400, 'JSON non valido');
  }
}

export function attachCommunication(server, opts = {}) {
  const env = opts.env || process.env;
  const sessionsDir = opts.sessionsDir || env.QWEN4_COMM_SESSIONS_DIR || path.join(QWEN_ROOT, 'communication-sessions');
  const adaptersDir = opts.adaptersDir || path.join(QWEN_ROOT, 'brave-extension', 'adapters');
  const manifestPath = opts.manifestPath || path.join(QWEN_ROOT, 'brave-extension', 'manifest.json');
  const dashboardDir = opts.dashboardDir || path.join(HERE, 'dashboard');
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5000;
  const openBrowser = opts.openBrowser || ((urls) => openInBrave(urls, { env }));
  const timers = opts.timers || { setTimeout, clearTimeout };
  const extensionOrigin = loadExtensionOrigin(manifestPath);
  const token = opts.token || generateToken();

  const orchestrator = createOrchestrator({
    llamaUrl: opts.llamaUrl,
    sessionsDir,
    adaptersDir,
    getWorkspace: opts.getWorkspace,
    fetchFn: opts.fetchFn,
    now: opts.now,
    timers: opts.timers,
    env,
    homeDir: opts.homeDir,
  });

  server?.on?.('close', () => close());
  const dashboards = new Set();
  const allConnections = new Set();
  let extConn = null;

  const envelope = (type, payload, sid) => {
    const msg = { v: 1, type, id: crypto.randomUUID(), ts: Date.now(), payload };
    if (sid) msg.sid = sid;
    return msg;
  };

  const unsubscribe = orchestrator.onEvent((event, sid) => {
    for (const conn of dashboards) conn.send(envelope('event', event, sid));
  });

  // ---------- HTTP ----------

  function serveStatic(req, res, pathname) {
    const entry = STATIC_FILES[pathname];
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Non trovato');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Metodo non consentito');
      return;
    }
    const [file, type] = entry;
    let content;
    try {
      content = fs.readFileSync(path.join(dashboardDir, file), 'utf8');
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
      res.end('Cruscotto /communication non installato.');
      return;
    }
    if (file === 'index.html') content = content.split(TOKEN_PLACEHOLDER).join(token);
    res.writeHead(200, { 'Content-Type': type, ...DASHBOARD_HEADERS });
    res.end(content);
  }

  async function routeApi(req, res, u) {
    const parts = u.pathname.split('/').filter(Boolean).slice(2); // dopo api/communication
    const method = req.method;
    let id;
    try {
      id = parts[1] ? decodeURIComponent(parts[1]) : undefined;
    } catch {
      throw new ApiError(404, 'Percorso non trovato');
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'presets') {
      return sendJson(res, 200, { ok: true, presets: loadPresets(adaptersDir) });
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'state') {
      return sendJson(res, 200, { ok: true, ...orchestrator.getState() });
    }
    if (parts[0] === 'sessions') {
      if (method === 'POST' && parts.length === 1) {
        const body = await readJsonBody(req);
        if (body.openBrowser !== undefined && typeof body.openBrowser !== 'boolean') throw new ApiError(400, 'openBrowser deve essere booleano');
        const session = orchestrator.createSession(body);
        const dashboardUrl = `http://127.0.0.1:${req.socket.localPort}/communication?session=${session.id}`;
        const payload = { ok: true, session, dashboardUrl, targetUrl: session.target.url };
        if (body.openBrowser === true) {
          try {
            await Promise.resolve(openBrowser([dashboardUrl, session.target.url]));
            payload.browser = { opened: true };
          } catch (err) {
            payload.browser = { opened: false, error: String(err?.message || err).slice(0, 200) };
          }
        }
        return sendJson(res, 201, payload);
      }
      if (method === 'GET' && parts.length === 2) return sendJson(res, 200, { ok: true, session: orchestrator.getSession(id) });
      if (method === 'GET' && parts.length === 3 && parts[2] === 'events') {
        const after = Number(u.searchParams.get('after') || 0);
        return sendJson(res, 200, { ok: true, ...orchestrator.getEvents(id, after) });
      }
      if (method === 'POST' && parts.length === 3 && parts[2] === 'actions') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, session: orchestrator.action(id, body) });
      }
    }
    throw new ApiError(404, 'Percorso non trovato');
  }

  /** Ritorna true se la richiesta è stata gestita (percorso /communication o /api/communication). */
  async function handleRequest(req, res, u) {
    if (!isCommunicationPath(u.pathname)) return false;
    try {
      if (u.pathname.startsWith('/api/communication')) {
        if (!tokenEquals(req.headers['x-qwen4-token'], token)) throw new ApiError(401, 'Token mancante o non valido');
        await routeApi(req, res, u);
      } else {
        serveStatic(req, res, u.pathname);
      }
    } catch (err) {
      if (err instanceof ApiError) sendJson(res, err.status, { ok: false, error: err.message });
      else {
        console.error('[communication] errore interno:', err?.message);
        sendJson(res, 500, { ok: false, error: 'Errore interno' });
      }
    }
    return true;
  }

  // ---------- WebSocket ----------

  function pushAlert(conn, code, message) {
    conn.send(envelope('event', { seq: 0, ts: Date.now(), kind: 'alert', data: { level: 'warn', code, message } }));
  }

  function setupConnection(conn, originKind) {
    allConnections.add(conn);
    let authed = false;
    let role = null;
    const helloTimer = timers.setTimeout(() => {
      if (!authed) conn.close(4408, 'hello timeout');
    }, helloTimeoutMs);
    helloTimer?.unref?.();

    conn.on('close', () => {
      timers.clearTimeout(helloTimer);
      allConnections.delete(conn);
      dashboards.delete(conn);
      if (extConn === conn) {
        extConn = null;
        orchestrator.setExtensionLink(null);
      }
    });

    conn.on('message', (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        conn.close(1007, 'invalid json');
        return;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        conn.close(1007, 'invalid envelope');
        return;
      }
      const validEnvelope = msg.v === 1 && typeof msg.type === 'string' && msg.type.length <= 64 && (msg.id === undefined || (typeof msg.id === 'string' && msg.id.length <= 64));
      const payload = msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : {};

      if (!authed) {
        if (!validEnvelope || msg.type !== 'hello') {
          conn.close(4401, 'hello required');
          return;
        }
        if (!tokenEquals(payload.token, token)) {
          conn.close(4401, 'invalid token');
          return;
        }
        if (payload.role !== 'dashboard' && payload.role !== 'extension') {
          conn.close(4403, 'invalid role');
          return;
        }
        if ((payload.role === 'extension') !== (originKind === 'extension')) {
          conn.close(4403, 'role does not match origin');
          return;
        }
        authed = true;
        role = payload.role;
        timers.clearTimeout(helloTimer);
        conn.send(envelope('welcome', { serverVersion: 1, role, session: orchestrator.getActiveSnapshot(), extension: orchestrator.getExtensionStatus() }));
        if (role === 'dashboard') {
          dashboards.add(conn);
        } else {
          const previous = extConn;
          extConn = conn;
          if (previous) previous.close(4000, 'replaced by a newer extension connection');
          orchestrator.setExtensionLink((type, data) => conn.send(envelope(type, data, orchestrator.getActiveId())));
        }
        return;
      }

      if (!validEnvelope) {
        pushAlert(conn, 'BAD_MESSAGE', 'Busta non valida: messaggio ignorato.');
        return;
      }
      if (msg.type === 'ping') {
        conn.send(envelope('pong', {}));
        return;
      }
      if (role === 'extension' && EXT_MESSAGE_TYPES.has(msg.type)) {
        orchestrator.onExtensionMessage({ type: msg.type, payload });
        return;
      }
      pushAlert(conn, 'UNKNOWN_TYPE', `Tipo di messaggio non previsto: ${String(msg.type).slice(0, 40)}`);
    });
  }

  function handleUpgrade(req, socket, head) {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      /* percorso non valido */
    }
    if (pathname !== '/communication/ws') {
      rejectUpgrade(socket, 404, 'Non trovato');
      return;
    }
    const verdict = guardUpgrade(req, { extensionOrigin });
    if (verdict.error) {
      rejectUpgrade(socket, verdict.status, verdict.error);
      return;
    }
    wsHandleUpgrade(req, socket, head, { onConnection: (conn) => setupConnection(conn, verdict.kind) });
  }

  function close() {
    unsubscribe();
    orchestrator.shutdown();
    for (const conn of [...allConnections]) conn.close(1001, 'server closing');
  }

  return { token, orchestrator, extensionOrigin, handleRequest, handleUpgrade, close, sessionsDir, adaptersDir };
}
