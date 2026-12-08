/*
 * QWEN4 Communication Bridge - content/bridge.js
 *
 * Thin DOM layer on top of lib/adapter-core.js (loaded first, same isolated world).
 * IDLE until the service worker sends `bind`: no observers, no timers before that.
 * It never clicks, fills or bypasses login / Cloudflare / captcha pages: it only reports
 * WAITING_FOR_HUMAN and waits. All site text is untrusted data and is only forwarded.
 *
 * Page knowledge (DeepSeek etc.) is encoded in adapters/*.json as ordered selector lists and is
 * BEST EFFORT (not verifiable without a logged-in session); structural tokens and the picker are
 * the resilience layers. Messages: background -> here {kind:'cmd', cmd, payload};
 * here -> background {kind:'event', type, payload}.
 */
(function () {
  'use strict';

  const G = globalThis;
  const Core = G.Qwen4AdapterCore;
  if (G.__qwen4BridgeLoaded) return; // scripting.executeScript on an already-injected tab
  if (!Core || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;
  G.__qwen4BridgeLoaded = true;

  const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
  const CLICKABLE = "button, [role='button']";
  const PROGRESS_MS = 2000;
  const TICK_MS = 500;
  const HUMAN_MS = 3000;

  const S = {
    adapter: null,
    bound: false,
    turn: null,
    human: null,
    humanTimer: null,
    lastHref: '',
    lastStateKey: '',
    tickTimer: null,
    observer: null,
    evalPending: false,
    depth: 0,
    picker: null
  };

  /* ------------------------------------------------------------ utils */

  function emit(type, payload) {
    try {
      const p = chrome.runtime.sendMessage({ kind: 'event', type, payload });
      if (p && typeof p.catch === 'function') p.catch(function () { /* worker restarting */ });
    } catch (e) {
      teardown(); // extension reloaded: this orphaned script must go quiet
    }
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function waitFor(fn, timeoutMs, stepMs) {
    const end = Date.now() + Math.max(0, timeoutMs || 0);
    for (;;) {
      let v = null;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() >= end) return null;
      await sleep(stepMs || 100);
    }
  }

  function qsa(sel, root) {
    try { return Array.from((root || document).querySelectorAll(sel)); } catch (e) { return []; }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  function follows(a, b) {
    return (a.compareDocumentPosition(b) & FOLLOWING) !== 0 && !a.contains(b);
  }

  function finite(v) { return typeof v === 'number' && isFinite(v) && v > 0; }

  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  function isEnabled(b) {
    if (b.disabled === true) return false;
    if (b.getAttribute('aria-disabled') === 'true') return false;
    for (const c of b.classList) if (/(^|[-_])disabled$/i.test(c)) return false;
    return getComputedStyle(b).pointerEvents !== 'none';
  }

  function svgButtons(scope) {
    const list = qsa(CLICKABLE, scope).filter(function (b) { return b.querySelector('svg') && isVisible(b); });
    return list.filter(function (b) { return !list.some(function (o) { return o !== b && b.contains(o); }); });
  }

  function labelOf(b) {
    return b.getAttribute('aria-label') || b.getAttribute('title') || b.getAttribute('data-testid') ||
      String(b.textContent || '').trim().slice(0, 40);
  }

  /* --------------------------------------------------------- resolver */

  function listFor(key) {
    const l = S.adapter && S.adapter.selectors && S.adapter.selectors[key];
    return Array.isArray(l) ? l : [];
  }

  /** Ordered list: the FIRST selector that yields a (visible) element wins. */
  function resolve(key, opts) {
    const o = opts || {};
    const empty = { selector: null, els: [] };
    if (S.depth > 2) return empty;
    S.depth++;
    try {
      for (const sel of listFor(key)) {
        let els = sel.charAt(0) === '@' ? tokenEls(sel, key) : qsa(sel);
        if (o.visible !== false) els = els.filter(isVisible);
        if (o.filter) els = els.filter(o.filter);
        if (els.length) return { selector: sel, els };
      }
      return empty;
    } finally { S.depth--; }
  }

  function first(key) { return resolve(key).els[0] || null; }

  /** Ancestor of the input holding >= 1 clickable svg button = the composer. */
  function composerInfo() {
    const input = first('input');
    if (!input) return { input: null, composer: null, buttons: [] };
    let a = input.parentElement;
    for (let i = 0; i < 8 && a && a !== document.body; i++, a = a.parentElement) {
      const btns = svgButtons(a).filter(function (b) { return !input.contains(b) && !b.contains(input); });
      if (btns.length) return { input, composer: a, buttons: btns };
    }
    return { input, composer: null, buttons: [] };
  }

  function inputIsEmpty(input) {
    const v = input.value !== undefined ? input.value : (input.textContent || '');
    return !String(v).trim();
  }

  /**
   * Stop button heuristics (best effort): stop-like label, a lone <rect> square icon, or - since the send
   * button turns into Stop while generating - a button that has a disabled-state attribute, is ENABLED
   * and sits next to an EMPTY input. A wrong answer is harmless: the 9.1 quorum has two other exits.
   */
  function looksLikeStopBtn(btn, input) {
    for (const a of ['aria-label', 'title', 'data-testid']) {
      const v = btn.getAttribute(a);
      if (v && Core.isStopLabel(v.replace(/[-_]/g, ' '))) return true;
    }
    const svg = btn.querySelector('svg');
    if (svg && svg.querySelector('rect') && !svg.querySelector('path,polygon,polyline,circle')) return true;
    const hasState = btn.hasAttribute('aria-disabled') || btn.hasAttribute('disabled');
    return !!(hasState && input && inputIsEmpty(input) && isEnabled(btn));
  }

  function answerBlocks() {
    const els = resolve('answer').els;
    return els.filter(function (e) { return !els.some(function (o) { return o !== e && o.contains(e); }); });
  }

  function regionFor(anchor) {
    const input = first('input');
    let best = anchor;
    let r = anchor.parentElement;
    for (let i = 0; i < 10 && r && r !== document.body && r !== document.documentElement; i++) {
      if (input && r.contains(input)) break;
      best = r;
      r = r.parentElement;
    }
    return best;
  }

  function tokenEls(token, key) {
    if (token === '@near-input-last-button') {
      const info = composerInfo();
      if (!info.buttons.length) return [];
      const btn = info.buttons[info.buttons.length - 1];
      if (key === 'stopButton') return looksLikeStopBtn(btn, info.input) ? [btn] : [];
      return [btn];
    }
    if (token === '@answer-ancestor') {
      const blocks = answerBlocks();
      const last = blocks[blocks.length - 1];
      if (!last) return [];
      const input = first('input');
      const base = S.turn && S.turn.base ? S.turn.base.block : null;
      let t = last;
      for (let i = 0; i < 6; i++) {
        const p = t.parentElement;
        if (!p || p === document.body || (input && p.contains(input)) || (base && base.isConnected && p.contains(base))) break;
        t = p;
      }
      return [t];
    }
    if (token === '@after-answer-buttons') {
      const blocks = answerBlocks();
      const last = blocks[blocks.length - 1];
      if (!last) return [];
      const comp = composerInfo().composer;
      const btns = svgButtons(regionFor(last)).filter(function (b) {
        return follows(last, b) && !(comp && comp.contains(b));
      });
      return btns.length >= 2 ? btns : [];
    }
    return [];
  }

  /* ------------------------------------------------- text extraction */

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'SVG', 'BUTTON', 'NOSCRIPT', 'TEMPLATE', 'INPUT', 'TEXTAREA', 'SELECT']);
  const BLOCK_TAGS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE',
    'TABLE', 'SECTION', 'ARTICLE', 'DETAILS', 'FIGURE', 'DL', 'DT', 'DD']);
  const SKIP_CLASS_RE = /code-block-banner|code-block-header|code-header|copy-button|katex-html|katex-mathml/i;

  function domToText(root) {
    const out = [];
    function walk(n) {
      if (n.nodeType === 3) { out.push(n.nodeValue.replace(/\s+/g, ' ')); return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (SKIP_TAGS.has(tag) || n.hidden || n.getAttribute('aria-hidden') === 'true') return;
      const cls = typeof n.className === 'string' ? n.className : '';
      if (n.classList.contains('katex')) {
        const ann = n.querySelector('annotation[encoding="application/x-tex"]');
        const tex = ann ? ann.textContent : n.textContent;
        out.push(n.parentElement && n.parentElement.classList.contains('katex-display') ? '\n$$' + tex + '$$\n' : '$' + tex + '$');
        return;
      }
      if (cls && SKIP_CLASS_RE.test(cls)) return;
      if (tag === 'PRE') {
        const code = n.querySelector('code') || n;
        const m = /language-([\w+#-]+)/.exec(code.className || '');
        out.push('\n```' + (m ? m[1] : '') + '\n' + String(code.textContent || '').replace(/\n$/, '') + '\n```\n');
        return;
      }
      if (tag === 'BR') { out.push('\n'); return; }
      if (tag === 'HR') { out.push('\n---\n'); return; }
      if (tag === 'TR') {
        out.push(Array.from(n.children).map(function (c) { return domToText(c).replace(/\n+/g, ' ').trim(); }).join(' | ') + '\n');
        return;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) out.push('\n');
      if (/^H[1-6]$/.test(tag)) out.push('#'.repeat(Number(tag.charAt(1))) + ' ');
      else if (tag === 'LI') {
        const p = n.parentElement;
        if (p && p.tagName === 'OL') {
          let i = 1;
          for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === 'LI') i++;
          out.push(i + '. ');
        } else out.push('- ');
      } else if (tag === 'BLOCKQUOTE') out.push('> ');
      const wrap = tag === 'STRONG' || tag === 'B' ? '**' : (tag === 'CODE' ? '`' : '');
      if (wrap) out.push(wrap);
      for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
      if (wrap) out.push(wrap);
      if (block) out.push('\n');
    }
    walk(root);
    return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractText(el) {
    if (!el) return '';
    try { return domToText(el); } catch (e) { return String(el.innerText || el.textContent || '').trim(); }
  }

  /* ------------------------------------- reasoning / answer snapshot */

  function findHeaders(scope, afterEl, untilEl, composer) {
    const out = [];
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    if (afterEl && afterEl.isConnected && scope.contains(afterEl)) {
      let n = afterEl;
      while (n.lastChild) n = n.lastChild;
      walker.currentNode = n;
    }
    let seen = 0;
    for (let n = walker.nextNode(); n && seen < 4000; n = walker.nextNode(), seen++) {
      if (untilEl && !untilEl.contains(n) && (untilEl.compareDocumentPosition(n) & FOLLOWING)) break;
      const v = n.nodeValue;
      if (!v || v.length > 80) continue;
      const c = Core.classifyReasoningHeader(v, S.adapter);
      if (!c.isHeader || !n.parentElement) continue;
      if (composer && composer.contains(n)) continue; // e.g. the "DeepThink" toggle in the composer
      out.push({ el: n.parentElement, inProgress: c.inProgress });
    }
    return out;
  }

  function textLen(el) { return (el.textContent || '').length; }

  /**
   * Final answer = LAST answer block of the last assistant turn that is NOT reasoning.
   * Reasoning = selectors.reasoning match, or the collapsible block under a header matching
   * reasoningHeaderPattern ("Thought for N seconds" / "Thinking" / ...). While the header still says
   * "Thinking" the last block IS the reasoning, so the answer is empty. Reasoning text is never returned,
   * only its length.
   */
  function snapshot(turn, opts) {
    const force = !!(opts && opts.force);
    const all = answerBlocks();
    const msgRes = resolve('assistantMessage');
    const tokenRoot = !!(msgRes.selector && msgRes.selector.charAt(0) === '@');
    const root = msgRes.els.length ? msgRes.els[msgRes.els.length - 1] : null;
    const blocks = root ? all.filter(function (b) { return root.contains(b); }) : all;
    const assistantCount = msgRes.els.length && !tokenRoot ? msgRes.els.length : all.length;
    const last = blocks[blocks.length - 1] || null;
    const comp = composerInfo().composer;
    const baseBlock = turn && turn.base && turn.base.block && turn.base.block.isConnected ? turn.base.block : null;

    // reasoning elements from the adapter (collapsed ones included), restricted to this turn
    const inZone = function (e) {
      if (root && !tokenRoot) return root.contains(e);
      return baseBlock ? follows(baseBlock, e) : true;
    };
    const selEls = resolve('reasoning', { visible: false, filter: inZone }).els;
    const scope = root && !tokenRoot ? root : document.body;
    const headers = scope ? findHeaders(scope, baseBlock, last, comp) : [];
    const lastHeader = headers[headers.length - 1] || null;

    const rEls = selEls.slice();
    let excluded = !!(last && selEls.some(function (e) { return e.contains(last); }));
    for (const h of headers) {
      let w = h.el;
      if (last) {
        while (w.parentElement && w.parentElement !== document.body && !w.parentElement.contains(last)) w = w.parentElement;
      }
      rEls.push(w);
      if (last && last !== w && follows(h.el, last)) {
        for (const b of blocks) if (b !== last && follows(h.el, b)) rEls.push(b);
      }
    }
    if (lastHeader && lastHeader.inProgress && last && follows(lastHeader.el, last)) excluded = true;
    if (excluded && last) rEls.push(last);

    const uniq = rEls.filter(function (e, i) {
      return rEls.indexOf(e) === i && !rEls.some(function (o) { return o !== e && o.contains(e); });
    });
    const reasoningChars = uniq.reduce(function (n, e) { return n + textLen(e); }, 0);

    const text = last && (!excluded || force) ? extractText(last) : '';

    const anchor = last || root;
    const bar = resolve('actionBar', {
      filter: function (e) {
        if (!anchor || (comp && comp.contains(e))) return false;
        return last ? follows(last, e) : (root.contains(e));
      }
    });

    const alert = alertText();
    return {
      text,
      assistantCount,
      stopVisible: resolve('stopButton').els.length > 0,
      actionBarVisible: bar.els.length > 0,
      reasoningDetected: uniq.length > 0 || headers.length > 0,
      reasoningChars,
      answerSeen: blocks.length > 0,
      lastBlock: last,
      alert
    };
  }

  function alertText() {
    return qsa("[role='alert'], [role='status'], [class*='toast' i]").filter(isVisible).slice(0, 5)
      .map(function (e) { return String(e.textContent || '').trim().slice(0, 300); }).join(' | ');
  }

  /* ----------------------------------------------------------- writers */

  function setNativeValue(el, text) {
    const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    desc.set.call(el, text); // native setter: bypasses React's per-instance value tracker
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function selectAll(el) {
    const sel = G.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function editableHas(el, text) {
    const got = norm(el.innerText || el.textContent);
    const want = norm(text);
    return got.length >= want.length * 0.97 && got.indexOf(want.slice(0, Math.min(80, want.length))) !== -1;
  }

  async function writeText(el, text, writer) {
    const kind = writer === 'auto' || !writer
      ? ((el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? 'react-textarea' : 'contenteditable')
      : writer;
    el.focus();
    if (kind === 'react-textarea' && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      setNativeValue(el, text);
      try { el.setSelectionRange(text.length, text.length); } catch (e) { /* not selectable */ }
      await sleep(30);
      return norm(el.value) === norm(text);
    }
    selectAll(el);
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
    await sleep(60);
    if (ok && editableHas(el, text)) return true;
    // fallback: synthetic paste carrying a DataTransfer
    selectAll(el);
    try { document.execCommand('delete'); } catch (e) { /* ignore */ }
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (e) { return false; }
    await sleep(120);
    return editableHas(el, text);
  }

  function pressEnter(input) {
    input.focus();
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    for (const t of ['keydown', 'keypress', 'keyup']) input.dispatchEvent(new KeyboardEvent(t, init));
    return true;
  }

  /* -------------------------------------------------------- page state */

  function setState(pageState, reason, force) {
    const key = pageState + '|' + (reason || '') + '|' + location.href;
    if (!force && key === S.lastStateKey) return;
    S.lastStateKey = key;
    emit('ext.state', {
      tabId: null, // filled in by the service worker (sender.tab.id)
      url: location.href,
      pageState,
      reason: reason || null,
      adapterId: S.adapter ? S.adapter.id : null
    });
  }

  function idleState() {
    if (S.human) setState('WAITING_FOR_HUMAN', S.human);
    else setState(S.turn && !S.turn.done ? 'GENERATING' : 'READY', null);
  }

  /* --------------------------------------------------------- turn loop */

  function stopLoop() {
    if (S.observer) { S.observer.disconnect(); S.observer = null; }
    if (S.tickTimer) { clearInterval(S.tickTimer); S.tickTimer = null; }
  }

  function scheduleEval() {
    if (S.evalPending) return;
    S.evalPending = true;
    setTimeout(function () { S.evalPending = false; evaluate(); }, 150);
  }

  function startLoop() {
    stopLoop();
    S.observer = new MutationObserver(scheduleEval);
    S.observer.observe(document.body, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['aria-disabled', 'disabled', 'class', 'aria-label']
    });
    S.tickTimer = setInterval(evaluate, TICK_MS);
  }

  function captureBaseline() {
    const s = snapshot(null);
    return { count: s.assistantCount, text: s.text, block: s.lastBlock, alert: s.alert };
  }

  function beginTurn(turnId, adapter, base, cmd) {
    const c = adapter.completion;
    const server = finite(cmd.timeoutMs) ? cmd.timeoutMs : 0;
    const quiet = finite(cmd.quietMs) ? cmd.quietMs : c.quietMs;
    const timeoutMs = server || c.timeoutMs;
    // the server owns the deadline (timeoutMs + 60 s safety), so it caps both modes when given
    const tracker = Core.createCompletionTracker({
      quietMs: quiet,
      quietMsDeepThink: Math.max(c.quietMsDeepThink, quiet),
      startTimeoutMs: Math.min(c.startTimeoutMs, timeoutMs),
      timeoutMs,
      timeoutMsDeepThink: server || c.timeoutMsDeepThink,
      deepThink: cmd.deepThink === true,
      baselineText: base.text,
      baselineCount: base.count
    });
    S.turn = {
      id: turnId, adapter, tracker, base, t0: Date.now(),
      accepted: false, done: false, paused: !!S.human, answerSeen: false,
      lastProgressAt: 0, lastProgressKey: ''
    };
    if (S.human) tracker.pause(Date.now());
    startLoop();
    evaluate();
  }

  function endTurn() {
    if (S.turn) S.turn.done = true;
    stopLoop();
    idleState();
  }

  function deliver(t, snap, completedBy) {
    if (Core.matchesBusy(snap.text, t.adapter)) {
      emit('answer.error', { turnId: t.id, code: 'SERVER_BUSY', detail: 'busy notice shown by the site', retryable: true });
    } else if (!snap.text.trim()) {
      emit('answer.error', { turnId: t.id, code: 'SELECTOR_NOT_FOUND', detail: 'answer text is empty (check the answer selector)', retryable: true, partialChars: 0 });
    } else {
      emit('answer.final', {
        turnId: t.id,
        text: Core.truncate(snap.text, Core.MAX_TEXT),
        reasoningChars: snap.reasoningChars,
        durationMs: Date.now() - t.t0,
        completedBy
      });
    }
  }

  function evaluate() {
    const t = S.turn;
    if (!t || t.done || t.paused || !S.bound) return;
    let snap;
    try { snap = snapshot(t); } catch (e) { return; }
    if (snap.answerSeen) t.answerSeen = true;
    const now = Date.now();

    if (snap.alert && snap.alert !== t.base.alert && Core.matchesBusy(snap.alert, t.adapter)) {
      emit('answer.error', { turnId: t.id, code: 'SERVER_BUSY', detail: 'busy notice (alert/toast) shown by the site', retryable: true });
      endTurn();
      return;
    }

    const res = t.tracker.observe({
      now,
      text: snap.text,
      assistantCount: snap.assistantCount,
      stopVisible: snap.stopVisible,
      actionBarVisible: snap.actionBarVisible,
      reasoningDetected: snap.reasoningDetected
    });

    if ((res.status === 'started' || res.status === 'done') && !t.accepted) {
      t.accepted = true;
      emit('prompt.accepted', { turnId: t.id });
      setState('GENERATING', null);
    }
    if (res.status === 'started') {
      const phase = snap.text ? 'answer' : 'reasoning';
      const chars = snap.text ? snap.text.length : snap.reasoningChars;
      const key = phase + ':' + chars;
      if (now - t.lastProgressAt >= PROGRESS_MS && key !== t.lastProgressKey) {
        t.lastProgressAt = now;
        t.lastProgressKey = key;
        emit('answer.progress', { turnId: t.id, chars, phase });
      }
    } else if (res.status === 'done') {
      deliver(t, snap, res.completedBy);
      endTurn();
    } else if (res.status === 'error') {
      let code = res.code;
      let detail = code === 'NO_START'
        ? 'no generation detected (no new message, no Stop button, no text change)'
        : 'no completion within the timeout';
      if (code === 'TIMEOUT' && !res.partialChars && !t.answerSeen) {
        code = 'SELECTOR_NOT_FOUND';
        detail = 'generation started but no answer block was found (check the answer selector)';
      }
      emit('answer.error', { turnId: t.id, code, detail, retryable: true, partialChars: res.partialChars || 0 });
      endTurn();
    }
  }

  /* ---------------------------------------------------------- commands */

  async function withPicker(adapter) {
    if (!adapter || adapter.id !== 'universal') return adapter;
    const a = JSON.parse(JSON.stringify(adapter));
    try {
      const key = 'picker:' + location.host;
      const got = await chrome.storage.local.get(key);
      const p = got && got[key];
      if (p && typeof p.inputSelector === 'string' && typeof p.responseSelector === 'string' &&
          p.inputSelector.length <= 500 && p.responseSelector.length <= 500) {
        a.selectors.input = [p.inputSelector];
        a.selectors.answer = [p.responseSelector];
        if (p.writer === 'react-textarea' || p.writer === 'contenteditable') a.writer = p.writer;
      }
    } catch (e) { /* storage unavailable: keep generic adapter */ }
    return a;
  }

  function checkHuman() {
    const hc = (S.adapter && S.adapter.humanCheck) || {};
    const hasInput = !!first('input'); // a usable chat box means the page is not blocked
    const vis = function (sels) { return !hasInput && (sels || []).some(function (s) { return qsa(s).some(isVisible); }); };
    return Core.detectHumanCheck({
      path: location.pathname,
      title: document.title,
      loginSelectorFound: vis(hc.loginSelectors),
      challengeSelectorFound: vis(hc.challengeSelectors),
      passwordFieldFound: vis(["input[type='password']"]),
      captchaSelectorFound: vis(["iframe[src*='recaptcha']", "iframe[src*='hcaptcha']", '.g-recaptcha', '.h-captcha'])
    }, S.adapter);
  }

  function humanTick() {
    if (!S.bound) return;
    let r;
    try { r = checkHuman(); } catch (e) { return; }
    const reason = r.waiting ? r.reason : null;
    const navigated = location.href !== S.lastHref;
    S.lastHref = location.href;
    if (reason !== S.human) {
      S.human = reason;
      const t = S.turn;
      if (t && !t.done) {
        if (reason) { t.paused = true; t.tracker.pause(Date.now()); }
        else { t.paused = false; t.tracker.resume(Date.now()); scheduleEval(); }
      }
      if (reason) setState('WAITING_FOR_HUMAN', reason);
      else setState(t && !t.done ? 'GENERATING' : 'READY', null);
    } else if (navigated) {
      idleState();
    }
  }

  async function doBind(adapter) {
    S.adapter = await withPicker(adapter);
    S.bound = true;
    S.human = null;
    S.lastStateKey = '';
    S.lastHref = location.href;
    if (S.humanTimer) clearInterval(S.humanTimer);
    S.humanTimer = setInterval(humanTick, HUMAN_MS);
    window.addEventListener('popstate', humanTick);
    window.addEventListener('hashchange', humanTick);
    let r;
    try { r = checkHuman(); } catch (e) { r = { waiting: false, reason: null }; }
    if (r.waiting) { S.human = r.reason; setState('WAITING_FOR_HUMAN', r.reason); } else setState('READY', null);
  }

  async function adoptAdapter(a) {
    if (a && typeof a === 'object' && Core.validateAdapter(a).length === 0) {
      S.adapter = await withPicker(a);
    }
    return S.adapter;
  }

  async function doSend(p) {
    const turnId = String(p.turnId || '');
    const fail = function (code, detail, retryable) {
      emit('answer.error', { turnId, code, detail, retryable: retryable !== false });
    };
    if (!S.bound) return fail('NO_TAB', 'bridge is not bound to this tab');
    const adapter = await adoptAdapter(p.adapter);
    if (!adapter) return fail('NO_TAB', 'no adapter');
    if (typeof p.text !== 'string' || !p.text) return fail('WRITE_FAILED', 'empty prompt text', false);
    if (S.turn && !S.turn.done) { S.turn.done = true; stopLoop(); }

    let hc;
    try { hc = checkHuman(); } catch (e) { hc = { waiting: false }; }
    if (hc.waiting) return fail('WAITING_FOR_HUMAN', hc.reason);

    const input = await waitFor(function () { return first('input'); }, 6000);
    if (!input) return fail('SELECTOR_NOT_FOUND', 'input');

    if (resolve('stopButton').els.length) {
      const idle = await waitFor(function () { return !resolve('stopButton').els.length; }, 10000, 250);
      if (!idle) return fail('SEND_FAILED', 'the page is still generating a previous answer');
    }

    const base = captureBaseline(); // BEFORE writing
    const wrote = await writeText(input, p.text, adapter.writer);
    if (!wrote) return fail('WRITE_FAILED', 'the input field does not contain the text after writing');

    let sent = false;
    if (adapter.send.method === 'button') {
      const btn = await waitFor(function () {
        const b = first('sendButton');
        return b && isEnabled(b) && !looksLikeStopBtn(b, input) ? b : null;
      }, adapter.send.buttonEnableTimeoutMs);
      if (btn) { btn.click(); sent = true; }
    }
    if (!sent) sent = pressEnter(input); // method "enter", or the button never became enabled
    if (!sent) return fail('SEND_FAILED', 'neither the send button nor Enter worked');

    beginTurn(turnId, adapter, base, p);
  }

  async function doRetry(p) {
    const turnId = String(p.turnId || (S.turn && S.turn.id) || '');
    const adapter = S.adapter;
    if (!S.bound || !adapter) return emit('answer.error', { turnId, code: 'NO_TAB', detail: 'bridge is not bound', retryable: true });
    let btn = resolve('regenerateButton').els[0] || null;
    if (!btn) {
      const blocks = answerBlocks();
      const last = blocks[blocks.length - 1];
      if (last) {
        btn = svgButtons(regionFor(last)).filter(function (b) { return follows(last, b); })
          .find(function (b) { return Core.isRegenerateLabel(labelOf(b)); }) || null;
      }
    }
    if (!btn) return emit('answer.error', { turnId, code: 'SELECTOR_NOT_FOUND', detail: 'regenerateButton', retryable: false });
    if (S.turn && !S.turn.done) { S.turn.done = true; stopLoop(); }
    const base = captureBaseline();
    btn.click();
    beginTurn(turnId, adapter, base, p);
  }

  function doForceRead(p) {
    const t = S.turn;
    const turnId = String(p.turnId || (t && t.id) || '');
    if (!S.bound || !S.adapter) return emit('answer.error', { turnId, code: 'NO_TAB', detail: 'bridge is not bound', retryable: true });
    const snap = snapshot(t, { force: true });
    const holder = { id: turnId, adapter: S.adapter, t0: t ? t.t0 : Date.now() };
    deliver(holder, snap, 'forced');
    endTurn();
  }

  function doAbort(p) {
    const t = S.turn;
    if (!t || (p.turnId && p.turnId !== t.id)) return;
    t.done = true;
    stopLoop();
    S.turn = null;
    idleState();
  }

  async function doProbe(p) {
    const adapter = (p.adapter && Core.validateAdapter(p.adapter).length === 0)
      ? await withPicker(p.adapter) : S.adapter;
    if (!adapter) return;
    const prev = S.adapter;
    S.adapter = adapter;
    const results = {};
    try {
      for (const key of Core.SELECTOR_KEYS) {
        results[key] = { found: false, selector: null };
        for (const sel of listFor(key)) {
          let els = sel.charAt(0) === '@' ? tokenEls(sel, key) : qsa(sel);
          if (key !== 'reasoning') els = els.filter(isVisible);
          if (els.length) { results[key] = { found: true, selector: sel }; break; }
        }
      }
    } finally { S.adapter = prev; }
    emit('probe.result', { adapterId: adapter.id, url: location.origin + location.pathname, results });
  }

  /* ------------------------------------------------------------ picker */

  const TEXT_TAGS = new Set(['P', 'LI', 'SPAN', 'CODE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'EM',
    'B', 'I', 'A', 'TD', 'TH', 'SUP', 'SUB', 'U']);
  const INPUT_SEL = "textarea, input:not([type='checkbox']):not([type='radio']):not([type='button']), " +
    "[contenteditable=''], [contenteditable='true'], [role='textbox']";

  function describePath(el) {
    const path = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      let nth = 1, siblings = 1;
      if (n.parentElement) {
        siblings = 0;
        for (const c of n.parentElement.children) {
          if (c.tagName === n.tagName) { siblings++; if (c === n) nth = siblings; }
        }
      }
      path.unshift({
        tag: n.tagName.toLowerCase(),
        id: n.id || '',
        classes: Array.from(n.classList),
        testid: n.getAttribute('data-testid') || '',
        ariaLabel: n.getAttribute('aria-label') || '',
        role: n.getAttribute('role') || '',
        placeholder: n.getAttribute('placeholder') || '',
        nth, siblings
      });
      if (n.tagName === 'BODY' || path.length > 14) break;
    }
    return path;
  }

  function pickerCleanup() {
    const p = S.picker;
    if (!p) return;
    for (const [type, fn] of p.listeners) G.removeEventListener(type, fn, true);
    p.overlay.remove();
    p.banner.remove();
    S.picker = null;
  }

  function pickerStart() {
    if (S.picker) pickerCleanup();
    const overlay = document.createElement('div');
    Object.assign(overlay.style, {
      position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', display: 'none', boxSizing: 'border-box',
      outline: '3px solid #FFD400', outlineOffset: '0', boxShadow: '0 0 0 6px #000', transition: 'none', animation: 'none'
    });
    const banner = document.createElement('div');
    Object.assign(banner.style, {
      position: 'fixed', top: '0', left: '0', right: '0', zIndex: '2147483647', pointerEvents: 'none',
      background: '#000', color: '#FFD400', font: '700 16px/1.4 system-ui, sans-serif', padding: '12px 16px',
      boxSizing: 'border-box', borderBottom: '3px solid #FFD400', textAlign: 'left'
    });
    document.documentElement.appendChild(overlay);
    document.documentElement.appendChild(banner);
    const st = { step: 1, overlay, banner, listeners: [], target: null, inputSelector: '', writer: 'auto' };
    S.picker = st;
    const say = function () {
      banner.textContent = (st.step === 1 ? '1/2 — clicca il campo dove si scrive' : '2/2 — clicca l’ultima risposta dell’IA') +
        '   (Esc = annulla)';
    };
    say();

    const place = function (el) {
      st.target = el;
      const r = el.getBoundingClientRect();
      Object.assign(overlay.style, {
        display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px'
      });
    };
    const block = function (e) { e.preventDefault(); e.stopImmediatePropagation(); };
    const on = function (type, fn) { st.listeners.push([type, fn]); G.addEventListener(type, fn, true); };

    on('mousemove', function (e) { if (e.target instanceof Element) place(e.target); });
    on('scroll', function () { if (st.target && st.target.isConnected) place(st.target); });
    for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick', 'contextmenu', 'dblclick']) on(t, block);
    on('keydown', function (e) {
      if (e.key === 'Escape') { block(e); pickerCleanup(); }
    });
    on('click', function (e) {
      block(e);
      if (!(e.target instanceof Element)) return;
      let el = e.target;
      if (st.step === 1) {
        el = el.closest(INPUT_SEL) || el;
        st.inputSelector = Core.buildSelectorFromPath(describePath(el));
        st.writer = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? 'react-textarea' : 'contenteditable';
        st.step = 2;
        say();
        return;
      }
      while (TEXT_TAGS.has(el.tagName) && el.parentElement && el.parentElement !== document.body) el = el.parentElement;
      const responseSelector = Core.buildSelectorFromPath(describePath(el), { generalizeLast: true });
      const host = location.host;
      const result = { host, inputSelector: st.inputSelector, responseSelector };
      const writer = st.writer;
      pickerCleanup();
      if (!result.inputSelector || !result.responseSelector) return;
      const rec = { inputSelector: result.inputSelector, responseSelector, writer, savedAt: Date.now() };
      chrome.storage.local.set({ ['picker:' + host]: rec }).then(async function () {
        if (S.adapter && S.adapter.id === 'universal') S.adapter = await withPicker(S.adapter);
        emit('picker.result', result);
      }).catch(function () { emit('picker.result', result); });
    });
  }

  /* ---------------------------------------------------------- dispatch */

  async function handleCmd(cmd, p) {
    switch (cmd) {
      case 'bind': return doBind(p.adapter);
      case 'send': return doSend(p);
      case 'retry': return doRetry(p);
      case 'forceRead': return doForceRead(p);
      case 'probe': return doProbe(p);
      case 'pickerStart': return pickerStart();
      case 'abort': return doAbort(p);
      default: return undefined;
    }
  }

  function teardown() {
    stopLoop();
    if (S.humanTimer) { clearInterval(S.humanTimer); S.humanTimer = null; }
    pickerCleanup();
    S.bound = false;
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.kind !== 'cmd' || sender.id !== chrome.runtime.id || sender.tab) return false;
    if (msg.cmd === 'ping') { sendResponse({ ok: true, bound: S.bound }); return false; }
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
    handleCmd(msg.cmd, payload).catch(function (e) {
      if (msg.cmd === 'send' || msg.cmd === 'retry') {
        emit('answer.error', {
          turnId: String(payload.turnId || ''), code: 'SEND_FAILED',
          detail: String(e && e.message ? e.message : e).slice(0, 200), retryable: true
        });
      }
    });
    sendResponse({ ok: true });
    return false;
  });

  emit('bridge.ready', { url: location.href });
})();
