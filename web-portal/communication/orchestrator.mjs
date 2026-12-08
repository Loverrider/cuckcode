// Orchestratore /communication: macchina a stati della sessione (PROTOCOL.md §4, §6, §10).
// Una sola sessione attiva; Parlante, Giudice e Sintesi sono serializzati da un mutex LLM unico.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './secret-filter.mjs';
import { callChat, LlmError } from './llm.mjs';
import { runJudge, clipText } from './verdict.mjs';
import { buildSpeakerMessages, buildSynthesisMessages, normalizeSynthesis, parseStance, roundDigest, SYNTH_SECTIONS } from './prompts.mjs';
import { collectWorkspaceFacts } from './workspace-facts.mjs';
import { getAdapter, resolveTarget } from './presets.mjs';
import { createSessionDir, readLatest, writeLatest, writeSessionJson, writeSummary, writeTranscript } from './session-store.mjs';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const BUSY_DELAYS_MS = [30000, 60000, 120000];
const SERVER_TIMEOUT_MARGIN_MS = 60000;
const STORED_TEXT_MAX = 60000;
const INCOMING_TEXT_MAX = 200000;
const DEFAULT_BUSY_PATTERNS = ['the server is busy', 'server is busy', '服务器繁忙'];
const OTHER_ERROR_CODES = new Set(['TIMEOUT', 'SELECTOR_NOT_FOUND', 'WRITE_FAILED', 'SEND_FAILED', 'NO_START', 'NO_TAB', 'EMPTY_ANSWER']);
const ERROR_TEXT = {
  TIMEOUT: 'Il sito IA non ha completato la risposta entro il tempo massimo.',
  SELECTOR_NOT_FOUND: 'Elemento della pagina non trovato (selettore). Prova il Probe o il Picker.',
  WRITE_FAILED: 'Scrittura del messaggio nella pagina non riuscita.',
  SEND_FAILED: 'Invio del messaggio non riuscito.',
  NO_START: 'La generazione della risposta non è partita.',
  NO_TAB: 'Scheda del sito IA non trovata.',
  EMPTY_ANSWER: 'La risposta ricevuta è vuota.',
};

const LLM = {
  speaker: { temperature: 0.5, top_p: 0.8, top_k: 20, max_tokens: 1200 },
  synthesis: { temperature: 0.3, max_tokens: 2500 },
};

export function sanitizeIncomingText(value, max = STORED_TEXT_MAX) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, max);
}

function shortLabel(value, max = 80) {
  return clipText(String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), max);
}

function mergeFindings(a, b) {
  const map = new Map();
  for (const f of [...a, ...b]) map.set(f.type, (map.get(f.type) || 0) + f.count);
  return [...map.entries()].map(([type, count]) => ({ type, count }));
}

function describeFindings(findings) {
  return findings.map((f) => `${f.type} x${f.count}`).join(', ');
}

function formatVerdictText(v) {
  const lines = [`${v.status} (${v.confidence})`];
  if (v.critique.length) lines.push(...v.critique.map((c) => `- ${c}`));
  if (v.verdict_for_web_ai) lines.push(`Per l'IA web: ${v.verdict_for_web_ai}`);
  if (v.next_step_for_local) lines.push(`Prossimo passo: ${v.next_step_for_local}`);
  return lines.join('\n');
}

export function createOrchestrator({
  llamaUrl,
  sessionsDir,
  adaptersDir,
  getWorkspace = () => process.cwd(),
  fetchFn = fetch,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  env = process.env,
  homeDir,
} = {}) {
  let session = null; // sessione corrente oppure l'ultima chiusa
  let extSend = null;
  const ext = { connected: false, tabId: null, url: null, pageState: null, reason: null, adapterId: null };
  const listeners = new Set();
  let llmTail = Promise.resolve();

  const redact = (text) => redactSecrets(text, homeDir ? { homeDir } : undefined);
  const isActive = () => Boolean(session && session.state !== 'CLOSED');

  // ---------- eventi, timeline, stato ----------

  function notify(event, sessionId) {
    for (const fn of listeners) {
      try {
        fn(event, sessionId);
      } catch {
        /* un ascoltatore difettoso non blocca la sessione */
      }
    }
  }

  function emit(s, kind, data) {
    const event = { seq: ++s.seq, ts: now(), kind, data };
    s.events.push(event);
    notify(event, s.id);
    return event;
  }

  function alert(s, level, code, message) {
    emit(s, 'alert', { level, code, message });
  }

  function addEntry(s, role, text, meta = {}) {
    const entry = { seq: ++s.seq, ts: now(), role, round: s.round, text, meta };
    s.timeline.push(entry);
    emit(s, 'timeline', { entry });
    return entry;
  }

  function setState(s, state, waitingReason = null) {
    if (s.state === state && s.waitingReason === waitingReason && s.lastEmittedPause === s.pauseRequested) return;
    s.state = state;
    s.waitingReason = waitingReason;
    s.lastEmittedPause = s.pauseRequested;
    emit(s, 'state', { state, round: s.round, waitingReason, pauseRequested: s.pauseRequested });
  }

  function snapshot(s) {
    return {
      id: s.id,
      goal: s.goal,
      target: { id: s.target.id, label: s.target.label, url: s.target.url },
      config: { ...s.config },
      workspace: s.workspace,
      state: s.state,
      round: s.round,
      pending: s.pending ? { ...s.pending } : null,
      waitingReason: s.waitingReason,
      pauseRequested: s.pauseRequested,
      lastVerdict: s.lastVerdict,
      timeline: [...s.timeline],
      createdAt: new Date(s.createdAt).toISOString(),
      closedAt: s.closedAt ? new Date(s.closedAt).toISOString() : null,
      dir: s.dir,
      summaryPath: s.summaryPath,
    };
  }

  function emitExtension(extra) {
    const data = { ...ext, ...(extra || {}) };
    if (session && isActive()) emit(session, 'extension', data);
    else notify({ seq: 0, ts: now(), kind: 'extension', data }, null);
  }

  // ---------- timer, attese, mutex ----------

  function setTimer(s, name, fn, ms) {
    clearTimer(s, name);
    const handle = timers.setTimeout(fn, ms);
    handle?.unref?.();
    s.timers[name] = handle;
  }

  function clearTimer(s, name) {
    if (s.timers[name]) {
      timers.clearTimeout(s.timers[name]);
      s.timers[name] = null;
    }
  }

  const sleep = (s) => new Promise((resolve) => { s.waiter = resolve; });
  function wake(s) {
    const w = s.waiter;
    s.waiter = null;
    w?.();
  }

  function withLlm(fn) {
    const run = llmTail.then(fn, fn);
    llmTail = run.catch(() => {});
    return run;
  }

  async function llmRetry(s, fn, { ignoreClose = false } = {}) {
    let lastError;
    for (let i = 0; i < 2; i += 1) {
      try {
        return { ok: true, value: await fn() };
      } catch (err) {
        if (s.closeRequested && !ignoreClose) return { ok: false, aborted: true };
        lastError = err;
      }
    }
    return { ok: false, error: lastError };
  }

  async function holdPaused(s, reason = null) {
    s.hold = true;
    s.resume = false;
    s.pauseRequested = false;
    setState(s, 'PAUSED', reason);
    while (!s.resume && !s.closeRequested) await sleep(s);
    s.hold = false;
    s.resume = false;
  }

  // ---------- estensione ----------

  function sendToExt(type, payload) {
    if (!extSend) return false;
    try {
      return extSend(type, payload) !== false;
    } catch {
      return false;
    }
  }

  function buildAdapter(target) {
    const loaded = getAdapter(adaptersDir, target.adapterId);
    const origin = new URL(target.url).origin;
    if (target.id === 'custom') return { ...(loaded || {}), id: 'universal', label: target.label, url: target.url, matches: [`${origin}/*`] };
    return loaded || { id: target.adapterId, label: target.label, url: target.url, matches: [`${origin}/*`] };
  }

  function sendBind(s) {
    if (sendToExt('tab.bind', { target: { id: s.target.id, label: s.target.label, url: s.target.url }, adapter: s.adapter })) s.bound = true;
  }

  function clearTurnTimers(s) {
    clearTimer(s, 'server');
    clearTimer(s, 'busy');
  }

  function turnOpen(s) {
    return Boolean(s && s.step === 'web' && s.turn && !s.turn.done && !s.turn.answer);
  }

  function armServerTimeout(s) {
    const t = s.turn;
    setTimer(
      s,
      'server',
      () => {
        s.timers.server = null;
        if (s.turn !== t || t.answer || t.done || s.closeRequested) return;
        alert(s, 'error', 'SERVER_TIMEOUT', 'Nessuna risposta dal sito IA entro il tempo massimo: sessione in pausa.');
        setState(s, 'PAUSED', 'server-timeout');
      },
      t.timeoutMs + SERVER_TIMEOUT_MARGIN_MS
    );
  }

  function holdForExtension(s) {
    clearTurnTimers(s);
    setState(s, 'WAITING_FOR_HUMAN', 'extension-missing');
    alert(s, 'warn', 'EXTENSION_MISSING', 'Estensione Brave non connessa: incolla la risposta a mano (manual-answer) o collega l\'estensione.');
  }

  /** Invia prompt.send. Ritorna false (e mette in attesa) se l'estensione non è raggiungibile. */
  function dispatchPrompt(s) {
    const t = s.turn;
    if (!extSend) {
      holdForExtension(s);
      return false;
    }
    if (!s.bound) sendBind(s);
    const text = redact(t.text).text;
    const ok = sendToExt('prompt.send', {
      turnId: t.turnId,
      text,
      adapter: s.adapter,
      deepThink: s.config.deepThink,
      timeoutMs: t.timeoutMs,
      quietMs: t.quietMs,
    });
    if (!ok) {
      holdForExtension(s);
      return false;
    }
    t.accepted = false;
    setState(s, 'WAITING_WEB');
    armServerTimeout(s);
    return true;
  }

  /** `prompt.retry` se il prompt era stato accettato, altrimenti nuovo `prompt.send`. */
  function retryTurn(s) {
    const t = s.turn;
    clearTimer(s, 'busy');
    if (!extSend) {
      holdForExtension(s);
      return false;
    }
    if (!t.accepted) return dispatchPrompt(s);
    if (!sendToExt('prompt.retry', { turnId: t.turnId })) {
      holdForExtension(s);
      return false;
    }
    setState(s, 'WAITING_WEB');
    armServerTimeout(s);
    return true;
  }

  function enterHuman(s, reason) {
    clearTurnTimers(s);
    setState(s, 'WAITING_FOR_HUMAN', shortLabel(reason, 60) || 'human-check');
    alert(s, 'info', 'WAITING_FOR_HUMAN', 'Il sito IA richiede un intervento umano (login, CAPTCHA o verifica): completalo nella scheda di Brave.');
  }

  function resumeAfterHuman(s) {
    const t = s.turn;
    if (!t.accepted) dispatchPrompt(s);
    else {
      setState(s, 'WAITING_WEB');
      armServerTimeout(s);
    }
  }

  function pauseWithError(s, code, detail) {
    clearTurnTimers(s);
    if (code === 'NO_TAB') s.bound = false;
    const base = ERROR_TEXT[code] || `Errore dal sito IA: ${code}`;
    alert(s, 'error', code, detail ? `${base} (${shortLabel(detail, 160)})` : base);
    setState(s, 'PAUSED', code.toLowerCase());
  }

  function onBusy(s) {
    const t = s.turn;
    clearTimer(s, 'server');
    addEntry(s, 'system', 'Il sito IA ha risposto "server occupato": non è una risposta valida e non viene usata.', { code: 'SERVER_BUSY' });
    setState(s, 'ERROR_RETRY', 'server-busy');
    if (s.config.manualConfirm) return;
    if (t.busyRetries >= BUSY_DELAYS_MS.length) {
      alert(s, 'error', 'SERVER_BUSY', 'Il sito IA è rimasto occupato dopo 3 tentativi: sessione in pausa.');
      setState(s, 'PAUSED', 'server-busy');
      return;
    }
    const delay = BUSY_DELAYS_MS[t.busyRetries];
    alert(s, 'info', 'SERVER_BUSY', `Server occupato: nuovo tentativo automatico tra ${delay / 1000} s.`);
    setTimer(
      s,
      'busy',
      () => {
        s.timers.busy = null;
        if (s.turn !== t || t.answer || s.state !== 'ERROR_RETRY' || s.closeRequested) return;
        t.busyRetries += 1;
        retryTurn(s);
      },
      delay
    );
  }

  function isBusyText(s, text) {
    if (text.length > 800) return false;
    const patterns = [...DEFAULT_BUSY_PATTERNS, ...(s.adapter?.errorPatterns?.busy || []).map((p) => String(p).toLowerCase())];
    const lower = text.toLowerCase();
    return patterns.some((p) => p && lower.includes(p));
  }

  // ---------- messaggi dall'estensione ----------

  function onExtState(s, p) {
    ext.tabId = Number.isInteger(p.tabId) ? p.tabId : null;
    ext.url = typeof p.url === 'string' ? clipText(p.url, 500) : null;
    ext.pageState = ['READY', 'GENERATING', 'WAITING_FOR_HUMAN', 'NO_TAB', 'ERROR'].includes(p.pageState) ? p.pageState : 'ERROR';
    ext.reason = p.reason ? shortLabel(p.reason, 60) : null;
    ext.adapterId = p.adapterId ? shortLabel(p.adapterId, 40) : null;
    emitExtension();
    if (!s || !isActive()) return;
    if (ext.pageState === 'NO_TAB') s.bound = false;
    if (ext.pageState === 'ERROR') alert(s, 'warn', 'EXT_PAGE_ERROR', `La pagina del sito IA segnala un errore${ext.reason ? ` (${ext.reason})` : ''}.`);
    if (!turnOpen(s)) return;
    if (ext.pageState === 'WAITING_FOR_HUMAN' && (s.state === 'WAITING_WEB' || s.state === 'ERROR_RETRY')) enterHuman(s, ext.reason || 'human-check');
    else if (ext.pageState === 'READY' && s.state === 'WAITING_FOR_HUMAN' && s.waitingReason !== 'extension-missing') resumeAfterHuman(s);
  }

  function liveTurn(s, p) {
    const t = s?.turn;
    if (!s || !isActive() || !turnOpen(s) || p.turnId !== t.turnId) {
      if (s && isActive()) alert(s, 'warn', 'STALE_TURN', 'Messaggio dell\'estensione ignorato: turno non corrente.');
      return null;
    }
    return t;
  }

  function onAnswerFinal(s, p) {
    const t = liveTurn(s, p);
    if (!t) return;
    const rawText = typeof p.text === 'string' ? p.text : '';
    if (rawText.length > INCOMING_TEXT_MAX) {
      pauseWithError(s, 'ANSWER_TOO_LARGE', `${rawText.length} caratteri`);
      return;
    }
    const text = sanitizeIncomingText(rawText).trim();
    if (!text) {
      pauseWithError(s, 'EMPTY_ANSWER');
      return;
    }
    if (isBusyText(s, text)) {
      onBusy(s);
      return;
    }
    acceptAnswer(s, t, {
      text,
      completedBy: shortLabel(p.completedBy, 40) || 'unknown',
      durationMs: Number.isFinite(p.durationMs) ? Math.max(0, Math.round(p.durationMs)) : null,
      reasoningChars: Number.isFinite(p.reasoningChars) ? Math.max(0, Math.round(p.reasoningChars)) : 0,
    });
  }

  function acceptAnswer(s, t, answer) {
    t.answer = answer;
    clearTurnTimers(s);
    wake(s);
  }

  function onAnswerError(s, p) {
    const t = liveTurn(s, p);
    if (!t) return;
    const code = String(p.code || '').toUpperCase();
    const detail = typeof p.detail === 'string' ? p.detail : '';
    if (code === 'SERVER_BUSY') onBusy(s);
    else if (code === 'WAITING_FOR_HUMAN') enterHuman(s, detail || ext.reason || 'human-check');
    else pauseWithError(s, OTHER_ERROR_CODES.has(code) ? code : shortLabel(code, 30) || 'UNKNOWN', detail);
  }

  function sanitizeProbe(p) {
    const results = {};
    for (const [key, value] of Object.entries(p.results && typeof p.results === 'object' ? p.results : {}).slice(0, 40)) {
      results[shortLabel(key, 40)] = { found: value?.found === true, selector: typeof value?.selector === 'string' ? clipText(value.selector, 300) : null };
    }
    return { adapterId: shortLabel(p.adapterId, 40), url: clipText(String(p.url ?? ''), 500), results };
  }

  /** Punto d'ingresso dei messaggi già validati come busta (type, payload) dal server WS. */
  function onExtensionMessage(msg) {
    const type = msg?.type;
    const p = msg?.payload && typeof msg.payload === 'object' ? msg.payload : {};
    const s = isActive() ? session : null;
    switch (type) {
      case 'ext.state':
        onExtState(s, p);
        break;
      case 'prompt.accepted': {
        const t = liveTurn(s, p);
        if (t) {
          t.accepted = true;
          if (s.state === 'SENDING') setState(s, 'WAITING_WEB');
        }
        break;
      }
      case 'answer.progress': {
        const t = s && turnOpen(s) && p.turnId === s.turn.turnId ? s.turn : null;
        if (t) emitExtension({ progress: { chars: Number(p.chars) || 0, phase: p.phase === 'reasoning' ? 'reasoning' : 'answer' } });
        break;
      }
      case 'answer.final':
        onAnswerFinal(s, p);
        break;
      case 'answer.error':
        onAnswerError(s, p);
        break;
      case 'probe.result':
        emitExtension({ probe: sanitizeProbe(p) });
        break;
      case 'picker.result':
        emitExtension({ picker: { host: shortLabel(p.host, 200), inputSelector: shortLabel(p.inputSelector, 300), responseSelector: shortLabel(p.responseSelector, 300) } });
        break;
      default:
        break;
    }
  }

  function setExtensionLink(sendFn) {
    extSend = typeof sendFn === 'function' ? sendFn : null;
    ext.connected = Boolean(extSend);
    if (!extSend) {
      ext.pageState = null;
      ext.reason = null;
    }
    emitExtension();
    const s = isActive() ? session : null;
    if (!s) return;
    if (!extSend) {
      alert(s, 'warn', 'EXTENSION_DISCONNECTED', 'Estensione Brave disconnessa.');
      return;
    }
    s.bound = false;
    sendBind(s);
    if (!turnOpen(s)) return;
    if ((s.state === 'WAITING_FOR_HUMAN' && s.waitingReason === 'extension-missing') || (s.state === 'WAITING_WEB' && !s.turn.accepted)) dispatchPrompt(s);
  }

  // ---------- passi della sessione ----------

  async function stepDraft(s) {
    setState(s, 'DRAFTING');
    const notes = [...s.userNotes];
    const completed = s.rounds.filter((r) => r.web != null);
    const messages = buildSpeakerMessages({
      goal: s.goal,
      facts: s.facts,
      rounds: completed,
      round: s.round,
      maxRounds: s.config.maxRounds,
      lastVerdict: s.lastVerdict,
      notes,
      carryNote: s.carryNote,
      label: s.target.label,
    });
    const res = await llmRetry(s, () =>
      withLlm(async () => {
        const raw = await callChat({ llamaUrl, fetchFn, messages, params: LLM.speaker, timeoutMs: 240000, signal: s.abort.signal });
        const parsed = parseStance(raw);
        if (!parsed.body) throw new LlmError('risposta del Parlante vuota');
        return parsed;
      })
    );
    if (s.closeRequested) return;
    if (!res.ok) {
      alert(s, 'error', 'LLM_ERROR', `Errore del modello locale (Parlante): ${shortLabel(res.error?.message, 160)}`);
      await holdPaused(s, 'llm-error');
      return;
    }
    const { stance, body } = res.value;
    let text = clipText(body, 3000);
    if (s.carryNote) text += `\n\n[Nota del revisore locale Qwen4]\n${s.carryNote}`;
    if (notes.length) text += `\n\n[Nota dell'utente]\n${notes.join('\n')}`;
    s.carryNote = '';
    s.userNotes.splice(0, notes.length);

    const red = redact(text);
    if (red.findings.length) {
      const risky = red.findings.some((f) => f.type !== 'home_path');
      alert(s, risky ? 'warn' : 'info', 'REDACTION', `Filtro anti-esfiltrazione: ${describeFindings(red.findings)}.`);
      addEntry(s, 'system', `Filtro anti-esfiltrazione: ${describeFindings(red.findings)}.`, { code: 'redaction', findings: red.findings });
    }
    s.turnCounter += 1;
    const turnId = `t${s.turnCounter}`;
    s.pending = { turnId, text: red.text, redactions: red.findings, mustConfirm: red.mustConfirm };
    s.pendingEntry = addEntry(s, 'local', red.text, { stance, turnId, status: 'pending' });
    s.rounds.push({ n: s.round, local: red.text, web: null, stance, turnId });
    emit(s, 'pending', { ...s.pending });
    s.step = 'confirm';
  }

  async function stepConfirm(s) {
    const needs = s.config.manualConfirm || s.pending.mustConfirm;
    if (!needs) {
      s.step = 'send';
      return;
    }
    if (!s.confirm) {
      if (!s.config.manualConfirm && s.pending.mustConfirm) alert(s, 'warn', 'MUST_CONFIRM', 'Il messaggio contiene segreti rimossi: conferma manuale richiesta.');
      setState(s, 'AWAITING_CONFIRM');
      while (!s.confirm && !s.closeRequested) await sleep(s);
    }
    if (s.closeRequested) return;
    const choice = s.confirm;
    s.confirm = null;
    if (choice === 'approve') {
      s.step = 'send';
      return;
    }
    s.pendingEntry.meta.status = 'rejected';
    s.rounds = s.rounds.filter((r) => r.turnId !== s.pending.turnId);
    s.pending = null;
    s.pendingEntry = null;
    emit(s, 'pending', null);
    addEntry(s, 'system', 'Messaggio scartato: alla ripresa verrà preparata una nuova bozza.', { code: 'rejected' });
    s.step = 'draft';
    s.pauseRequested = true;
  }

  async function stepSend(s) {
    const p = s.pending;
    const completion = s.adapter?.completion || {};
    const deep = s.config.deepThink;
    s.turn = {
      turnId: p.turnId,
      text: p.text,
      accepted: false,
      answer: null,
      done: false,
      busyRetries: 0,
      timeoutMs: Number(deep ? completion.timeoutMsDeepThink || 900000 : completion.timeoutMs || 240000),
      quietMs: Number(deep ? completion.quietMsDeepThink || 8000 : completion.quietMs || 2500),
    };
    s.pendingEntry.meta.status = 'sent';
    s.pending = null;
    s.pendingEntry = null;
    s.step = 'web';
    emit(s, 'pending', null);
    addEntry(s, 'system', `Messaggio inviato a ${s.target.label}.`, { code: 'sent', turnId: s.turn.turnId });
    setState(s, 'SENDING');
    dispatchPrompt(s);
  }

  async function stepWeb(s) {
    const t = s.turn;
    while (!t.answer && !s.closeRequested) await sleep(s);
    if (s.closeRequested || !t.answer) return;
    t.done = true;
    clearTurnTimers(s);
    const a = t.answer;
    addEntry(s, 'web', a.text, { untrusted: true, completedBy: a.completedBy, durationMs: a.durationMs, reasoningChars: a.reasoningChars, turnId: t.turnId });
    const record = s.rounds.find((r) => r.turnId === t.turnId);
    record.web = a.text;
    const stance = record.stance;
    const periodic = s.config.verdictEvery > 0 && s.round % s.config.verdictEvery === 0;
    s.step = periodic || stance === 'DISAGREE' || stance === 'CONVERGED' ? 'judge' : 'advance';
  }

  function judgeInput(s) {
    const completed = s.rounds.filter((r) => r.web != null);
    const last = completed[completed.length - 1];
    return {
      goal: s.goal,
      facts: s.facts,
      digests: completed.map(roundDigest),
      lastWeb: last.web,
      source: s.target.label,
      round: last.n,
      previousVerdict: s.lastVerdict,
    };
  }

  function recordVerdict(s, verdict) {
    s.lastVerdict = verdict;
    s.verdicts.push(verdict);
    addEntry(s, 'judge', formatVerdictText(verdict), { verdict });
    emit(s, 'verdict', verdict);
    if (verdict.status === 'DRIFTING' || verdict.status === 'FLAWED_THEORY') {
      s.carryNote = verdict.verdict_for_web_ai || verdict.next_step_for_local || '';
      alert(s, 'warn', verdict.status, `Il Giudice segnala ${verdict.status}: la nota verrà allegata al prossimo messaggio.`);
    }
  }

  async function stepJudge(s) {
    setState(s, 'JUDGING');
    const res = await withLlm(() => runJudge({ llamaUrl, input: judgeInput(s), fetchFn, signal: s.abort.signal }));
    if (s.closeRequested) return;
    if (res.error === 'llm') {
      alert(s, 'error', 'LLM_ERROR', `Errore del modello locale (Giudice): ${shortLabel(res.detail, 160)}`);
      await holdPaused(s, 'llm-error');
      return;
    }
    if (res.fallback) alert(s, 'warn', 'VERDICT_INVALID', 'Il Giudice non ha prodotto un verdetto valido: serve una decisione dell\'utente.');
    recordVerdict(s, res.verdict);
    s.step = 'advance';
    if (res.verdict.status === 'CONVERGED') s.step = 'synth';
    else if (res.verdict.status === 'NEEDS_HUMAN') {
      await holdPaused(s, 'judge-needs-human');
      if (s.round >= s.config.maxRounds) s.step = 'synth';
    }
  }

  async function runManualJudge(s) {
    try {
      const res = await withLlm(() => runJudge({ llamaUrl, input: judgeInput(s), fetchFn, signal: s.abort.signal }));
      if (res.error === 'llm') alert(s, 'error', 'LLM_ERROR', `Errore del modello locale (Giudice): ${shortLabel(res.detail, 160)}`);
      else if (res.error !== 'aborted') recordVerdict(s, res.verdict);
    } finally {
      s.judging = false;
    }
  }

  function stepAdvance(s) {
    persist(s);
    if (s.round >= s.config.maxRounds) {
      s.step = 'synth';
      return;
    }
    s.round += 1;
    s.step = 'draft';
  }

  async function synthesize(s) {
    setState(s, 'SYNTHESIZING');
    const completed = s.rounds.filter((r) => r.web != null);
    const messages = buildSynthesisMessages({ goal: s.goal, facts: s.facts, rounds: completed, verdicts: s.verdicts, label: s.target.label });
    const res = await llmRetry(
      s,
      () =>
        withLlm(async () => {
          const raw = await callChat({ llamaUrl, fetchFn, messages, params: LLM.synthesis, timeoutMs: 300000 });
          if (!raw.trim()) throw new LlmError('sintesi vuota');
          return raw;
        }),
      { ignoreClose: true }
    );
    if (res.ok) return normalizeSynthesis(res.value);
    alert(s, 'error', 'LLM_ERROR', `Sintesi non generata dal modello locale: ${shortLabel(res.error?.message, 160)}`);
    const fallback = SYNTH_SECTIONS.map((h) => {
      if (h === '## Decisione') return `${h}\nSintesi automatica non disponibile (errore del modello locale): consulta la trascrizione.`;
      if (h === '## Piano finale') return `${h}\nRiepilogo dei round:\n${completed.map(roundDigest).join('\n')}`;
      return `${h}\nNon specificato.`;
    });
    return fallback.join('\n\n');
  }

  function persist(s) {
    try {
      writeSessionJson(s.dir, { ...snapshot(s), verdicts: s.verdicts });
    } catch (err) {
      alert(s, 'error', 'PERSIST_ERROR', `Salvataggio della sessione non riuscito: ${shortLabel(err.message, 160)}`);
    }
  }

  async function finalize(s) {
    clearTurnTimers(s);
    if (s.closeRequested && s.turn && !s.turn.done && !s.turn.answer) sendToExt('abort', { turnId: s.turn.turnId });
    let synthesis = null;
    if (s.rounds.some((r) => r.web != null)) synthesis = await synthesize(s);
    s.closedAt = now();
    s.pending = null;
    s.pendingEntry = null;
    s.state = 'CLOSED';
    s.waitingReason = null;
    s.pauseRequested = false;
    let transcriptPath = null;
    try {
      transcriptPath = writeTranscript(s.dir, { id: s.id, target: s.target, timeline: s.timeline });
      if (synthesis) {
        s.summaryPath = writeSummary(s.dir, {
          session: { id: s.id, goal: s.goal, target: s.target, round: s.round, lastVerdict: s.lastVerdict },
          synthesis,
          closedIso: new Date(s.closedAt).toISOString(),
        });
      }
      writeSessionJson(s.dir, { ...snapshot(s), verdicts: s.verdicts });
      writeLatest(sessionsDir, {
        id: s.id,
        dir: s.dir,
        goal: s.goal,
        target: s.target.label,
        state: 'CLOSED',
        closedAt: new Date(s.closedAt).toISOString(),
        summaryPath: s.summaryPath,
        transcriptPath,
      });
    } catch (err) {
      alert(s, 'error', 'PERSIST_ERROR', `Salvataggio della sessione non riuscito: ${shortLabel(err.message, 160)}`);
    }
    emit(s, 'state', { state: 'CLOSED', round: s.round, waitingReason: null, pauseRequested: false });
    emit(s, 'pending', null);
  }

  async function runLoop(s) {
    while (!s.closeRequested && s.step !== 'synth') {
      try {
        if (s.pauseRequested) {
          await holdPaused(s, null);
          continue;
        }
        switch (s.step) {
          case 'draft': await stepDraft(s); break;
          case 'confirm': await stepConfirm(s); break;
          case 'send': await stepSend(s); break;
          case 'web': await stepWeb(s); break;
          case 'judge': await stepJudge(s); break;
          case 'advance': stepAdvance(s); break;
          default: s.step = 'draft';
        }
      } catch (err) {
        alert(s, 'error', 'INTERNAL_ERROR', `Errore interno: ${shortLabel(err?.message, 160)}`);
        await holdPaused(s, 'internal-error');
      }
    }
    try {
      await finalize(s);
    } catch (err) {
      alert(s, 'error', 'INTERNAL_ERROR', `Chiusura non riuscita: ${shortLabel(err?.message, 160)}`);
      s.state = 'CLOSED';
    }
  }

  // ---------- API pubblica ----------

  function validateRequest(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Body JSON non valido');
    const goal = typeof body.goal === 'string' ? sanitizeIncomingText(body.goal, 10000).trim() : '';
    if (!goal || goal.length > 4000) throw new ApiError(400, 'goal obbligatorio (1..4000 caratteri)');
    const int = (name, def, min, max) => {
      const v = body[name] === undefined ? def : body[name];
      if (!Number.isInteger(v) || v < min || v > max) throw new ApiError(400, `${name} deve essere un intero tra ${min} e ${max}`);
      return v;
    };
    const bool = (name, def) => {
      const v = body[name] === undefined ? def : body[name];
      if (typeof v !== 'boolean') throw new ApiError(400, `${name} deve essere booleano`);
      return v;
    };
    const config = {
      maxRounds: int('maxRounds', 6, 1, 20),
      verdictEvery: int('verdictEvery', 2, 0, 10),
      manualConfirm: bool('manualConfirm', true),
      deepThink: bool('deepThink', false),
    };
    let workspace;
    if (body.workspace === undefined || body.workspace === null || body.workspace === '') workspace = path.resolve(getWorkspace());
    else if (typeof body.workspace === 'string') workspace = path.resolve(body.workspace);
    else throw new ApiError(400, 'workspace deve essere una stringa');
    let isDir = false;
    try {
      isDir = fs.statSync(workspace).isDirectory();
    } catch {
      /* non esiste */
    }
    if (!isDir) throw new ApiError(400, 'workspace non è una cartella esistente');
    let target;
    try {
      target = resolveTarget({ target: body.target, customUrl: body.customUrl }, adaptersDir, env);
    } catch (err) {
      throw new ApiError(err.status || 400, err.message);
    }
    return { goal, config, workspace, target };
  }

  function createSession(body) {
    if (isActive()) throw new ApiError(409, 'Esiste già una sessione /communication attiva');
    const { goal, config, workspace, target } = validateRequest(body);
    const { id, dir } = createSessionDir(sessionsDir, goal, now());
    const goalRed = redact(goal);
    const s = {
      id, dir, goal: goalRed.text, target, adapter: null, config, workspace,
      facts: collectWorkspaceFacts(workspace, { maxChars: 3000, homeDir }),
      state: 'DRAFTING', round: 1, step: 'draft', pending: null, pendingEntry: null, waitingReason: null,
      pauseRequested: false, lastEmittedPause: false, lastVerdict: null, verdicts: [], timeline: [], events: [], seq: 0,
      createdAt: now(), closedAt: null, summaryPath: null,
      rounds: [], userNotes: [], carryNote: '', turn: null, turnCounter: 0, bound: false,
      confirm: null, hold: false, resume: false, closeRequested: false, judging: false,
      timers: { server: null, busy: null }, waiter: null, abort: new AbortController(),
    };
    s.adapter = buildAdapter(target);
    session = s;
    emit(s, 'state', { state: s.state, round: s.round, waitingReason: null, pauseRequested: false });
    addEntry(s, 'system', `Sessione avviata con ${target.label}.`, { code: 'started' });
    if (goalRed.findings.length) alert(s, 'warn', 'REDACTION', `Segreti rimossi dall'obiettivo: ${describeFindings(goalRed.findings)}.`);
    persist(s);
    if (extSend) sendBind(s);
    runLoop(s).catch(() => {});
    return snapshot(s);
  }

  function requireSession(id) {
    if (!session || session.id !== id) throw new ApiError(404, 'Sessione non trovata');
    return session;
  }

  function getSession(id) {
    return snapshot(requireSession(id));
  }

  function getEvents(id, after = 0) {
    const s = requireSession(id);
    const from = Number.isFinite(Number(after)) ? Number(after) : 0;
    const events = s.events.filter((e) => e.seq > from).slice(0, 500);
    return { events, lastSeq: events.length ? events[events.length - 1].seq : Math.min(from, s.seq), state: s.state };
  }

  function getState() {
    return { active: isActive() ? snapshot(session) : null, extension: { ...ext }, latest: readLatest(sessionsDir) };
  }

  function addUserNote(s, rawText) {
    const text = sanitizeIncomingText(rawText, 4000).trim();
    if (!text) throw new ApiError(400, 'text obbligatorio (1..4000 caratteri)');
    const red = redact(text);
    if (red.findings.length) alert(s, 'warn', 'REDACTION', `Segreti rimossi dalla nota utente: ${describeFindings(red.findings)}.`);
    addEntry(s, 'user', red.text, { code: 'inject' });
    if (s.pending) {
      const merged = redact(`${s.pending.text}\n\n[Nota dell'utente]\n${red.text}`);
      s.pending = { ...s.pending, text: merged.text, redactions: mergeFindings(s.pending.redactions, merged.findings), mustConfirm: s.pending.mustConfirm || merged.mustConfirm };
      s.pendingEntry.text = merged.text;
      const record = s.rounds.find((r) => r.turnId === s.pending.turnId);
      if (record) record.local = merged.text;
      emit(s, 'pending', { ...s.pending });
    } else {
      s.userNotes.push(red.text);
    }
  }

  function requirePending(s, turnId, what) {
    if (s.state !== 'AWAITING_CONFIRM' || !s.pending) throw new ApiError(409, `Nessun messaggio in attesa di conferma (${what})`);
    if (turnId !== s.pending.turnId) throw new ApiError(409, 'turnId non corrisponde al messaggio in attesa');
  }

  function requireOpenTurn(s, what) {
    if (!turnOpen(s)) throw new ApiError(409, `Nessun turno in attesa di risposta web (${what})`);
  }

  function action(id, body) {
    const s = requireSession(id);
    const name = body && typeof body === 'object' ? body.action : undefined;
    if (typeof name !== 'string') throw new ApiError(400, 'action obbligatoria');
    if (s.state === 'CLOSED') throw new ApiError(409, 'La sessione è chiusa');
    switch (name) {
      case 'approve': {
        requirePending(s, body.turnId, 'approve');
        if (body.text !== undefined) {
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 20000) throw new ApiError(400, 'text deve essere una stringa di 1..20000 caratteri');
          const red = redact(sanitizeIncomingText(body.text, 20000));
          if (red.findings.length) alert(s, 'warn', 'REDACTION', `Filtro anti-esfiltrazione sul testo modificato: ${describeFindings(red.findings)}.`);
          s.pending = { ...s.pending, text: red.text, redactions: red.findings };
          s.pendingEntry.text = red.text;
          const record = s.rounds.find((r) => r.turnId === s.pending.turnId);
          if (record) record.local = red.text;
          emit(s, 'pending', { ...s.pending });
        }
        s.confirm = 'approve';
        wake(s);
        break;
      }
      case 'reject':
        requirePending(s, body.turnId, 'reject');
        s.confirm = 'reject';
        wake(s);
        break;
      case 'pause':
        if (s.state !== 'PAUSED') {
          s.pauseRequested = true;
          alert(s, 'info', 'PAUSE_REQUESTED', 'Pausa richiesta: la sessione si fermerà al prossimo punto di controllo.');
          emit(s, 'state', { state: s.state, round: s.round, waitingReason: s.waitingReason, pauseRequested: true });
        }
        break;
      case 'resume':
        if (s.hold) {
          s.resume = true;
          wake(s);
        } else if (s.pauseRequested) {
          s.pauseRequested = false;
          emit(s, 'state', { state: s.state, round: s.round, waitingReason: s.waitingReason, pauseRequested: false });
        } else if (turnOpen(s) && s.state === 'PAUSED') retryTurn(s);
        else if (turnOpen(s) && s.state === 'WAITING_FOR_HUMAN') {
          if (!extSend) throw new ApiError(409, 'Estensione non connessa');
          resumeAfterHuman(s);
        } else throw new ApiError(409, 'Nessuna pausa da riprendere');
        break;
      case 'judge':
        if (!s.rounds.some((r) => r.web != null)) throw new ApiError(409, 'Nessuna risposta web da giudicare');
        if (s.judging) throw new ApiError(409, 'Giudizio già in corso');
        s.judging = true;
        runManualJudge(s).catch(() => {});
        break;
      case 'inject':
        addUserNote(s, body.text);
        break;
      case 'force-read':
        requireOpenTurn(s, 'force-read');
        if (!sendToExt('answer.forceRead', { turnId: s.turn.turnId })) throw new ApiError(409, 'Estensione non connessa');
        break;
      case 'retry':
        requireOpenTurn(s, 'retry');
        if (!extSend) throw new ApiError(409, 'Estensione non connessa');
        retryTurn(s);
        break;
      case 'manual-answer': {
        requireOpenTurn(s, 'manual-answer');
        if (body.turnId !== s.turn.turnId) throw new ApiError(409, 'turnId non corrisponde al turno corrente');
        const text = typeof body.text === 'string' ? sanitizeIncomingText(body.text).trim() : '';
        if (!text || body.text.length > INCOMING_TEXT_MAX) throw new ApiError(400, 'text obbligatorio (1..200000 caratteri)');
        acceptAnswer(s, s.turn, { text, completedBy: 'manual', durationMs: null, reasoningChars: 0 });
        break;
      }
      case 'probe':
        if (!sendToExt('probe', { adapter: s.adapter })) throw new ApiError(409, 'Estensione non connessa');
        break;
      case 'picker':
        if (!sendToExt('picker.start', {})) throw new ApiError(409, 'Estensione non connessa');
        break;
      case 'close':
        s.closeRequested = true;
        s.abort.abort();
        clearTurnTimers(s);
        wake(s);
        break;
      default:
        throw new ApiError(400, `Azione sconosciuta: ${shortLabel(name, 40)}`);
    }
    return snapshot(s);
  }

  function shutdown() {
    if (!session) return;
    clearTimer(session, 'server');
    clearTimer(session, 'busy');
    session.abort.abort();
  }

  return {
    createSession,
    getSession,
    getEvents,
    getState,
    action,
    onExtensionMessage,
    setExtensionLink,
    getExtensionStatus: () => ({ ...ext }),
    getActiveSnapshot: () => (isActive() ? snapshot(session) : null),
    getActiveId: () => (isActive() ? session.id : null),
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    isExtensionConnected: () => ext.connected,
    shutdown,
  };
}
