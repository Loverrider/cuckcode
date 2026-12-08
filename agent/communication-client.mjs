// Client CLI per /communication: avvia/segue sessioni sul portale locale (vedi web-portal/communication/PROTOCOL.md).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_PORTAL_URL = `http://127.0.0.1:${process.env.QWEN4_PORTAL_PORT || 8088}`;

const OUTDATED_MSG =
  'Il portale in esecuzione è una versione vecchia (senza /communication). ' +
  'Chiudilo e riavvialo con start-portal (oppure `node web-portal/server.mjs`), poi riprova.';

export class PortalOutdatedError extends Error {
  constructor(message = OUTDATED_MSG) {
    super(message);
    this.name = 'PortalOutdatedError';
  }
}

const ROLE_LABELS = {
  local: 'QWEN4 CODE (Locale)',
  web: 'IA web',
  judge: 'Verdetto Qwen4 (Giudice)',
  user: 'Utente',
  system: 'Sistema',
};

export function defaultRuntimeDir(qwen4Root) {
  return process.env.QWEN4_RUNTIME_DIR || path.join(qwen4Root, 'web-portal', '.runtime');
}

export function defaultSessionsDir(qwen4Root) {
  return process.env.QWEN4_COMM_SESSIONS_DIR || path.join(qwen4Root, 'communication-sessions');
}

// ---------- argomenti ----------

function isHttpsUrl(s) {
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
}

function toInt(v, min, max) {
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export function parseCommunicationArgs(rest, presetIds = []) {
  const text = Array.isArray(rest) ? rest.join(' ') : String(rest ?? '');
  const tokens = text.split(/\s+/).filter(Boolean);
  const out = {
    sub: 'help',
    goal: '',
    target: null,
    customUrl: null,
    options: { maxRounds: 6, verdictEvery: 2, manualConfirm: true, deepThink: false },
  };
  if (tokens.length === 0) return out;

  const first = tokens[0].toLowerCase();
  if (first === 'help' && tokens.length === 1) return out;
  if (first === 'status' && tokens.length === 1) return { ...out, sub: 'status' };
  if (first === 'load') return { ...out, sub: 'load', goal: tokens[1] || '' };

  const ids = presetIds.map((p) => String(p).toLowerCase());
  const setTarget = (value) => {
    if (isHttpsUrl(value)) {
      out.customUrl = value;
      out.target = null;
      return true;
    }
    if (ids.includes(value.toLowerCase())) {
      out.target = value.toLowerCase();
      out.customUrl = null;
      return true;
    }
    return false;
  };

  const words = [];
  for (const t of tokens) {
    let m;
    if ((m = /^--target=(.+)$/i.exec(t))) {
      if (!setTarget(m[1])) out.target = m[1].toLowerCase(); // il server rifiuterà un id sconosciuto
    } else if ((m = /^--rounds=(\d+)$/i.exec(t))) {
      const n = toInt(m[1], 1, 20);
      if (n) out.options.maxRounds = n;
    } else if ((m = /^--every=(\d+)$/i.exec(t))) {
      const n = toInt(m[1], 0, 10);
      if (n !== null) out.options.verdictEvery = n;
    } else if (t.toLowerCase() === '--semi-auto') out.options.manualConfirm = false;
    else if (t.toLowerCase() === '--deepthink') out.options.deepThink = true;
    else words.push(t);
  }

  // target posizionale: ultimo token, solo se resta almeno una parola di obiettivo
  if (words.length >= 2 && !out.target && !out.customUrl) {
    if (setTarget(words[words.length - 1])) words.pop();
  }

  out.goal = words.join(' ');
  out.sub = out.goal ? 'start' : 'help';
  return out;
}

// ---------- portale ----------

async function fetchWithTimeout(fetchFn, url, init = {}, timeoutMs = 3000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ensurePortal({
  portalUrl = DEFAULT_PORTAL_URL,
  qwen4Root,
  llamaUrl,
  spawnFn = spawn,
  fetchFn = globalThis.fetch,
  timeoutMs = 10000,
  pollMs = 250,
} = {}) {
  const isUp = async () => {
    try {
      const res = await fetchWithTimeout(fetchFn, `${portalUrl}/api/status`, {}, 1500);
      return res.ok;
    } catch {
      return false;
    }
  };
  if (await isUp()) return { started: false };

  const script = path.join(qwen4Root, 'web-portal', 'server.mjs');
  const env = { ...process.env };
  if (llamaUrl) env.QWEN4_URL = llamaUrl;
  const child = spawnFn(process.execPath, [script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
    env,
  });
  child?.on?.('error', () => {});
  child?.unref?.();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (await isUp()) return { started: true };
  }
  throw new Error(`Portale non raggiungibile su ${portalUrl} dopo ${Math.round(timeoutMs / 1000)} s.`);
}

export function readToken(runtimeDir) {
  const file = path.join(runtimeDir, 'comm-token');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').trim();
  } catch {
    throw new PortalOutdatedError(
      'Token del portale non trovato (comm-token): il portale in esecuzione è vecchio o non è stato avviato direttamente. ' +
        'Chiudilo e riavvialo con start-portal, poi riprova.'
    );
  }
  if (!raw) throw new PortalOutdatedError('Token del portale vuoto: riavvia il portale e riprova.');
  return raw;
}

export function createCommClient({ portalUrl = DEFAULT_PORTAL_URL, token, fetchFn = globalThis.fetch } = {}) {
  async function call(method, apiPath, body, { outdatedOn404 = false } = {}) {
    const headers = { 'X-Qwen4-Token': token };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchWithTimeout(fetchFn, `${portalUrl}/api/communication${apiPath}`, init, 15000);
    } catch (err) {
      throw new Error(`Portale non raggiungibile (${err.message}).`);
    }
    if (res.status === 404 && outdatedOn404) throw new PortalOutdatedError();
    if (res.status === 401) throw new Error('Token rifiutato dal portale: è stato riavviato? Riprova il comando.');
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* corpo non JSON */
    }
    if (!res.ok || !data || data.ok === false) {
      throw new Error(data?.error || `Errore portale HTTP ${res.status}`);
    }
    return data;
  }

  return {
    presets: async () => (await call('GET', '/presets', undefined, { outdatedOn404: true })).presets,
    state: () => call('GET', '/state', undefined, { outdatedOn404: true }),
    start: (body) => call('POST', '/sessions', body, { outdatedOn404: true }),
    session: async (id) => (await call('GET', `/sessions/${encodeURIComponent(id)}`)).session,
    events: (id, after = 0) =>
      call('GET', `/sessions/${encodeURIComponent(id)}/events?after=${Number(after) || 0}`),
    action: (id, action, extra = {}) =>
      call('POST', `/sessions/${encodeURIComponent(id)}/actions`, { action, ...extra }),
  };
}

// ---------- eventi ----------

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function roleLabel(role, targetLabel) {
  if (role === 'web') return `IA web (${targetLabel || 'web'}, Brave)`;
  return ROLE_LABELS[role] || String(role);
}

export function formatEvent(event, { targetLabel } = {}) {
  if (!event || typeof event !== 'object') return null;
  const d = event.data || {};
  switch (event.kind) {
    case 'timeline': {
      const e = d.entry || d;
      if (e.role === 'judge') return null; // già mostrato dall'evento `verdict`
      const label = roleLabel(e.role, targetLabel);
      const round = e.round ? `R${e.round} ` : '';
      if (e.role === 'web') return `[${round}${label}] [non fidato] ${clip(e.text, 240)}`;
      return `[${round}${label}] ${clip(e.text, e.role === 'local' ? 400 : 240)}`;
    }
    case 'state': {
      const reason = d.waitingReason ? ` (${d.waitingReason})` : '';
      return `[stato] ${d.state}${d.round ? ` · round ${d.round}` : ''}${reason}`;
    }
    case 'alert':
      return `[${d.level || 'info'}] ${clip(d.message, 300)}`;
    case 'verdict': {
      const conf = typeof d.confidence === 'number' ? ` (${d.confidence.toFixed(2)})` : '';
      const next = d.next_step_for_local ? ` — ${clip(d.next_step_for_local, 200)}` : '';
      return `[${ROLE_LABELS.judge}] ${d.status}${conf}${next}`;
    }
    case 'pending':
      return d && d.text ? '[in attesa] messaggio da confermare nel cruscotto' : null;
    default:
      return null;
  }
}

function stateOf(res) {
  const s = res?.state;
  return typeof s === 'string' ? s : s?.state;
}

export async function monitorSession(client, id, { signal, onEvent, intervalMs = 1000, maxErrors = 5 } = {}) {
  const wait = (ms) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(done, ms);
      function done() {
        signal?.removeEventListener('abort', done);
        clearTimeout(t);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });

  let after = 0;
  let errors = 0;
  while (!signal?.aborted) {
    try {
      const res = await client.events(id, after);
      errors = 0;
      for (const ev of res.events || []) {
        if (typeof ev.seq === 'number' && ev.seq > after) after = ev.seq;
        onEvent?.(ev);
      }
      if (typeof res.lastSeq === 'number' && res.lastSeq > after) after = res.lastSeq;
      if (stateOf(res) === 'CLOSED') return await client.session(id);
    } catch (err) {
      if (err instanceof PortalOutdatedError || ++errors >= maxErrors) throw err;
    }
    await wait(intervalMs);
  }
  return { detached: true };
}

// ---------- archivio ----------

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function insideDir(dir, file) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function loadSummary({ sessionsDir, id } = {}) {
  let sessionId = id;
  if (!sessionId) {
    const latestFile = path.join(sessionsDir, 'latest.json');
    let latest;
    try {
      latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
    } catch {
      throw new Error(`Nessuna sessione /communication trovata in ${sessionsDir}.`);
    }
    sessionId = latest?.id;
  }
  if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId) || sessionId.includes('..')) {
    throw new Error('Id sessione non valido.');
  }
  const summaryPath = path.join(sessionsDir, sessionId, 'summary.md');
  if (!insideDir(sessionsDir, summaryPath)) throw new Error('Id sessione non valido.');
  let text;
  try {
    text = fs.readFileSync(summaryPath, 'utf8');
  } catch {
    throw new Error(`Sintesi non trovata: ${summaryPath} (la sessione è stata chiusa con almeno una risposta web?).`);
  }
  return { id: sessionId, summaryPath, text };
}
