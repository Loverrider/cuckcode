/*
 * QWEN4 Communication Bridge - adapter-core.js
 *
 * PURE logic: no DOM, no chrome.* APIs, no timers. Classic script that assigns
 * `globalThis.Qwen4AdapterCore`, so it can be loaded as a content script, via
 * importScripts() in the service worker, from popup.html, and inside a Node
 * `vm` context for unit tests (no URL / console / TextEncoder are used here).
 *
 * Contract: web-portal/communication/PROTOCOL.md (section 9 adapters, 9.1 quorum).
 */
(function (root) {
  'use strict';

  var PRESET_IDS = ['deepseek', 'gemini', 'aistudio', 'google-ai-mode', 'perplexity', 'chatgpt'];
  var MAX_TEXT = 200000;
  var STRUCTURAL_TOKENS = ['@near-input-last-button', '@answer-ancestor', '@after-answer-buttons'];
  var SELECTOR_KEYS = ['input', 'sendButton', 'stopButton', 'answer', 'assistantMessage',
    'reasoning', 'actionBar', 'regenerateButton'];

  /* ------------------------------------------------------------------ *
   * Completion tracker (PROTOCOL 9.1 quorum)
   * ------------------------------------------------------------------ */

  function numOr(v, d) {
    return typeof v === 'number' && isFinite(v) && v >= 0 ? v : d;
  }

  /**
   * Quorum, no single selector is blocking:
   *  - start: assistant count increased OR stop visible OR (non-empty) text differs from baseline;
   *    otherwise NO_START after startTimeoutMs.
   *  - stable: the final-answer text (reasoning EXCLUDED by the caller) is non-empty, fresh
   *    (differs from the baseline or a new assistant message exists) and unchanged for quiet ms.
   *  - done: stable && !stopVisible -> 'stop-gone+stable'; stable && actionBarVisible -> 'action-bar+stable'.
   *  - DeepThink (flag or reasoning detected) -> quietMsDeepThink / timeoutMsDeepThink.
   *  - timeout -> error TIMEOUT with partialChars.
   * pause(now)/resume(now) freeze the clock (human-check pauses) without failing the turn.
   */
  function createCompletionTracker(options) {
    var o = options || {};
    var cfg = {
      quietMs: numOr(o.quietMs, 2500),
      quietMsDeepThink: numOr(o.quietMsDeepThink, 8000),
      startTimeoutMs: numOr(o.startTimeoutMs, 45000),
      timeoutMs: numOr(o.timeoutMs, 240000),
      timeoutMsDeepThink: numOr(o.timeoutMsDeepThink, 900000)
    };
    var clock = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
    var t0 = typeof o.now === 'number' ? o.now : clock();
    var baselineText = typeof o.baselineText === 'string' ? o.baselineText : '';
    var baselineCount = numOr(o.baselineCount, 0);
    var deepFlag = o.deepThink === true;

    var started = false;
    var reasoningSeen = false;
    var lastText = '';
    var lastChangeAt = t0;
    var pausedAt = null;
    var terminal = null;

    function at(obs) {
      return obs && typeof obs.now === 'number' ? obs.now : clock();
    }

    function isDeep() { return deepFlag || reasoningSeen; }

    function observe(obs) {
      var ob = obs || {};
      if (terminal) return terminal;
      var t = at(ob);
      var text = typeof ob.text === 'string' ? ob.text : '';
      var count = typeof ob.assistantCount === 'number' && isFinite(ob.assistantCount)
        ? ob.assistantCount : baselineCount;
      if (ob.reasoningDetected) reasoningSeen = true;
      if (pausedAt !== null) return { status: started ? 'started' : 'waiting' };

      if (!started) {
        var countUp = count > baselineCount;
        var textChanged = text.length > 0 && text !== baselineText;
        if (countUp || ob.stopVisible === true || textChanged) {
          started = true;
          lastText = text;
          lastChangeAt = t;
        } else if (t - t0 >= cfg.startTimeoutMs) {
          terminal = { status: 'error', code: 'NO_START', partialChars: 0 };
          return terminal;
        } else {
          return { status: 'waiting' };
        }
      } else if (text !== lastText) {
        lastText = text;
        lastChangeAt = t;
      }

      var deep = isDeep();
      var quiet = deep ? cfg.quietMsDeepThink : cfg.quietMs;
      var fresh = count > baselineCount || text !== baselineText;
      var stable = fresh && text.trim().length > 0 && (t - lastChangeAt) >= quiet;
      if (stable && ob.stopVisible !== true) {
        terminal = { status: 'done', completedBy: 'stop-gone+stable' };
        return terminal;
      }
      if (stable && ob.actionBarVisible === true) {
        terminal = { status: 'done', completedBy: 'action-bar+stable' };
        return terminal;
      }
      var limit = deep ? cfg.timeoutMsDeepThink : cfg.timeoutMs;
      if (t - t0 >= limit) {
        terminal = { status: 'error', code: 'TIMEOUT', partialChars: text.length };
        return terminal;
      }
      return { status: 'started' };
    }

    function pause(now) {
      if (pausedAt === null) pausedAt = typeof now === 'number' ? now : clock();
    }

    function resume(now) {
      if (pausedAt === null) return;
      var t = typeof now === 'number' ? now : clock();
      var d = Math.max(0, t - pausedAt);
      t0 += d;
      lastChangeAt += d;
      pausedAt = null;
    }

    return {
      observe: observe,
      pause: pause,
      resume: resume,
      isStarted: function () { return started; },
      isDeepThink: isDeep,
      isPaused: function () { return pausedAt !== null; },
      config: function () { return { quietMs: cfg.quietMs, quietMsDeepThink: cfg.quietMsDeepThink,
        startTimeoutMs: cfg.startTimeoutMs, timeoutMs: cfg.timeoutMs, timeoutMsDeepThink: cfg.timeoutMsDeepThink }; }
    };
  }

  /* ------------------------------------------------------------------ *
   * Busy / human-check classification
   * ------------------------------------------------------------------ */

  var DEFAULT_BUSY = ['The server is busy', '服务器繁忙'];
  var BUSY_MAX_LEN = 600; // a real busy notice is short; long answers may merely quote it

  /** Case-insensitive substring match (no regex from adapter data -> no ReDoS). */
  function matchesBusy(text, adapter, maxLen) {
    if (typeof text !== 'string' || !text) return false;
    var cap = typeof maxLen === 'number' ? maxLen : BUSY_MAX_LEN;
    if (text.length > cap) return false;
    var list = adapter && adapter.errorPatterns && Array.isArray(adapter.errorPatterns.busy)
      ? adapter.errorPatterns.busy : DEFAULT_BUSY;
    var hay = text.toLowerCase();
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (typeof p === 'string' && p && hay.indexOf(p.toLowerCase()) !== -1) return true;
    }
    return false;
  }

  var DEFAULT_CHALLENGE_TITLES = ['just a moment', 'attention required', 'checking your browser',
    'verify you are human', 'security check', 'un attimo', '请稍候'];
  var DEFAULT_LOGIN_PATHS = ['/sign_in', '/signin', '/sign-in', '/login', '/log-in', '/accounts/login'];
  var DEFAULT_CAPTCHA_PATHS = ['/sorry/'];
  var DEFAULT_CAPTCHA_TITLES = ['captcha', 'unusual traffic'];

  function anyContains(hay, list) {
    if (typeof hay !== 'string' || !hay) return false;
    var h = hay.toLowerCase();
    for (var i = 0; i < list.length; i++) {
      if (typeof list[i] === 'string' && list[i] && h.indexOf(list[i].toLowerCase()) !== -1) return true;
    }
    return false;
  }

  function listOf(adapter, key) {
    var hc = adapter && adapter.humanCheck;
    return hc && Array.isArray(hc[key]) ? hc[key] : [];
  }

  /**
   * Never bypasses anything: only classifies. Order: challenge title -> captcha -> login -> challenge widget.
   * (a Turnstile widget embedded in a sign-in form is reported as 'login').
   * @returns {{waiting:boolean, reason:('login'|'cloudflare'|'captcha'|null)}}
   */
  function detectHumanCheck(info, adapter) {
    var i = info || {};
    var path = typeof i.path === 'string' ? i.path : '';
    var title = typeof i.title === 'string' ? i.title : '';
    if (anyContains(title, DEFAULT_CHALLENGE_TITLES.concat(listOf(adapter, 'challengeTitlePatterns')))) {
      return { waiting: true, reason: 'cloudflare' };
    }
    if (i.captchaSelectorFound === true || anyContains(path, DEFAULT_CAPTCHA_PATHS) ||
        anyContains(title, DEFAULT_CAPTCHA_TITLES)) {
      return { waiting: true, reason: 'captcha' };
    }
    if (anyContains(path, DEFAULT_LOGIN_PATHS.concat(listOf(adapter, 'loginPathPatterns'))) ||
        i.loginSelectorFound === true || i.passwordFieldFound === true) {
      return { waiting: true, reason: 'login' };
    }
    if (i.challengeSelectorFound === true) return { waiting: true, reason: 'cloudflare' };
    return { waiting: false, reason: null };
  }

  /* ------------------------------------------------------------------ *
   * Reasoning header helpers
   * ------------------------------------------------------------------ */

  var IN_PROGRESS_RE = /^\s*(?:thinking\b|思考中|正在思考|pensando|ragionando)/i;

  /** Compile `reasoningHeaderPattern` anchored at the start of a SHORT header text. */
  function compileHeaderPattern(pattern) {
    if (typeof pattern !== 'string' || !pattern || pattern.length > 200) return null;
    try { return new RegExp('^\\s*(?:' + pattern + ')', 'i'); } catch (e) { return null; }
  }

  /** @returns {{isHeader:boolean, inProgress:boolean}} */
  function classifyReasoningHeader(text, adapter) {
    var none = { isHeader: false, inProgress: false };
    if (typeof text !== 'string') return none;
    var t = text.trim();
    if (!t || t.length > 80) return none;
    var re = compileHeaderPattern(adapter && adapter.reasoningHeaderPattern);
    if (!re || !re.test(t)) return none;
    return { isHeader: true, inProgress: IN_PROGRESS_RE.test(t) };
  }

  var REGENERATE_RE = /regenerate|retry|try again|重新生成|重试|rigenera|riprova/i;
  function isRegenerateLabel(label) {
    return typeof label === 'string' && label.length <= 120 && REGENERATE_RE.test(label);
  }

  var STOP_RE = /\b(?:stop|interrompi|arresta|ferma)\b|停止|中止/i;
  function isStopLabel(label) {
    return typeof label === 'string' && label.length <= 120 && STOP_RE.test(label);
  }

  /* ------------------------------------------------------------------ *
   * Selector heuristics (picker)
   * ------------------------------------------------------------------ */

  function isRandomSegment(s) {
    if (s.length < 5) return false;
    var hasD = /\d/.test(s);
    var hasL = /[A-Za-z]/.test(s);
    if (hasD && hasL) return !/^[A-Za-z]+\d{1,3}$/.test(s); // html5, base64 are words
    if (hasL && /[a-z]/.test(s) && /[A-Z]/.test(s)) {
      var trans = 0;
      for (var i = 1; i < s.length; i++) {
        var a = s.charAt(i - 1), b = s.charAt(i);
        var al = a >= 'a' && a <= 'z', au = a >= 'A' && a <= 'Z';
        var bl = b >= 'a' && b <= 'z', bu = b >= 'A' && b <= 'Z';
        if ((al && bu) || (au && bl)) trans++;
      }
      return trans >= 3 && s.length / (trans + 1) < 3; // AbCdE yes, ReactMarkdown no
    }
    return false;
  }

  /** True for CSS-in-JS / CSS-module / build-hash classes that change between deploys. */
  function isHashedClass(className) {
    if (typeof className !== 'string') return false;
    var c = className.trim();
    if (!c) return false;
    if (c.charAt(0) === '_') return true;
    if (/^(?:css|sc|jsx|emotion|styled|svelte|jss)-/i.test(c)) return true;
    var segs = c.split(/[-_]+/);
    for (var i = 0; i < segs.length; i++) if (isRandomSegment(segs[i])) return true;
    return false;
  }

  function isStableId(id) {
    if (typeof id !== 'string' || !id || id.length > 64) return false;
    if (id.indexOf(':') !== -1 || /^\d+$/.test(id) || /\d{4,}/.test(id)) return false;
    if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(id)) return false;
    return !isHashedClass(id);
  }

  // Tailwind-like utilities and layout words are not identifying.
  var UTILITY_CLASS_RE = new RegExp('^(?:flex|grid|block|inline|hidden|relative|absolute|fixed|static|sticky|' +
    'container|wrapper|content|inner|outer|active|open|show|visible|selected|disabled|' +
    '(?:text|bg|border|rounded|p[xytblr]?|m[xytblr]?|w|h|gap|min|max|font|leading|tracking|items|justify|self|' +
    'overflow|opacity|z|top|left|right|bottom|inset|space|divide|ring|shadow|transition|duration|ease|cursor|' +
    'select|pointer|whitespace|break|truncate|object|aspect|order|col|row|basis|grow|shrink)-[\\w/.\\[\\]%-]+|' +
    '[a-z]{1,3}-(?:\\d|\\[|full|auto|px))$', 'i');

  function stableClasses(d) {
    var list = Array.isArray(d.classes) ? d.classes
      : (typeof d.classes === 'string' ? d.classes.split(/\s+/) : []);
    var out = [];
    for (var i = 0; i < list.length && out.length < 2; i++) {
      var c = list[i];
      if (typeof c !== 'string' || c.length < 4 || c.length > 40) continue;
      if (!/^[A-Za-z][A-Za-z0-9]*(?:[-_]+[A-Za-z0-9]+)*$/.test(c)) continue;
      if (isHashedClass(c) || UTILITY_CLASS_RE.test(c)) continue;
      out.push(c);
    }
    return out;
  }

  function cssIdent(s) {
    var str = String(s);
    var out = str.replace(/[^A-Za-z0-9_\u00A0-\uFFFF-]/g, function (ch) { return '\\' + ch; });
    if (/^[0-9]/.test(out)) out = '\\3' + out.charAt(0) + ' ' + out.slice(1);
    return out;
  }

  function cssAttr(name, value) {
    var v = String(value).replace(/[\r\n]+/g, ' ').replace(/["\\]/g, '\\$&');
    return '[' + name + '="' + v + '"]';
  }

  function str(v) { return typeof v === 'string' && v.trim() ? v.trim() : ''; }

  /**
   * pathDescriptors: ordered OUTERMOST -> target. Each:
   *  { tag, id, classes, testid, ariaLabel, role, placeholder, nth, siblings }
   * (nth = 1-based index among same-tag siblings, siblings = count of same-tag siblings incl. self).
   * Picks, for the target: #id, [data-testid], tag[aria-label], tag[role], tag[placeholder], stable class;
   * else walks up to the nearest stable ancestor (id / testid / aria-label / stable class) and chains
   * `tag:nth-of-type(n)` with ' > '.
   * opts.generalizeLast: the target segment must match ALL answers (drop #id and nth-of-type).
   */
  function buildSelectorFromPath(pathDescriptors, opts) {
    var path = Array.isArray(pathDescriptors) ? pathDescriptors : [];
    if (!path.length) return '';
    var generalize = !!(opts && opts.generalizeLast);
    var segs = [];
    for (var i = path.length - 1; i >= 0; i--) {
      var d = path[i] || {};
      var isTarget = i === path.length - 1;
      var tag = (str(d.tag) || '*').toLowerCase();
      var id = str(d.id);
      var testid = str(d.testid || d.testId);
      var aria = str(d.ariaLabel);
      var role = str(d.role);
      var ph = str(d.placeholder);
      var cls = stableClasses(d);
      var seg = null, anchor = false;

      if (id && isStableId(id) && !(isTarget && generalize)) { seg = '#' + cssIdent(id); anchor = true; }
      else if (testid && !isHashedClass(testid)) { seg = cssAttr('data-testid', testid); anchor = true; }
      else if (aria && aria.length <= 80) { seg = tag + cssAttr('aria-label', aria); anchor = true; }
      else if (isTarget && role) { seg = tag + cssAttr('role', role); anchor = true; }
      else if (isTarget && ph && ph.length <= 80) { seg = tag + cssAttr('placeholder', ph); anchor = true; }
      else if (cls.length) { seg = tag + '.' + cls.map(cssIdent).join('.'); anchor = true; }

      if (!seg) {
        seg = tag;
        var multi = typeof d.siblings === 'number' ? d.siblings > 1 : typeof d.nth === 'number';
        if (multi && typeof d.nth === 'number' && !(isTarget && generalize)) {
          seg += ':nth-of-type(' + Math.max(1, Math.floor(d.nth)) + ')';
        }
      }
      segs.unshift(seg);
      if (anchor) break;
      if (segs.length >= 10) break;
    }
    return segs.join(' > ');
  }

  /* ------------------------------------------------------------------ *
   * Match patterns
   * ------------------------------------------------------------------ */

  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'); }

  /** Chrome match pattern (https only here) -> RegExp, or null if malformed. */
  function matchPatternToRegExp(pattern) {
    if (typeof pattern !== 'string') return null;
    var m = /^(https?|\*):\/\/(\*|\*\.[^\/*:]+|[^\/*:]+)(:\d+)?(\/.*)$/.exec(pattern);
    if (!m) return null;
    var scheme = m[1] === '*' ? 'https?' : m[1];
    var host = m[2] === '*' ? '[^/:]+'
      : (m[2].indexOf('*.') === 0 ? '(?:[^/:]+\\.)?' + escRe(m[2].slice(2)) : escRe(m[2]));
    var port = m[3] ? escRe(m[3]) : '(?::\\d+)?';
    var p = m[4].split('*').map(escRe).join('.*');
    return new RegExp('^' + scheme + ':\\/\\/' + host + port + p + '$', 'i');
  }

  function matchesUrl(patterns, url) {
    if (!Array.isArray(patterns) || typeof url !== 'string') return false;
    var u = url.split('#')[0];
    for (var i = 0; i < patterns.length; i++) {
      var re = matchPatternToRegExp(patterns[i]);
      if (re && re.test(u)) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ *
   * Adapter validation (PROTOCOL 9)
   * ------------------------------------------------------------------ */

  var MATCH_RE = /^https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d+)?\/\S*$/i;
  var HTTPS_URL_RE = /^https:\/\/[^\s\/@]+(?:\/\S*)?$/i;

  function isStrArray(v) {
    if (!Array.isArray(v)) return false;
    for (var i = 0; i < v.length; i++) if (typeof v[i] !== 'string') return false;
    return true;
  }

  function validateAdapter(json) {
    var errs = [];
    if (!json || typeof json !== 'object' || Array.isArray(json)) return ['adapter must be an object'];
    var a = json;
    var universal = a.id === 'universal';
    if (typeof a.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id)) errs.push('id must match [a-z0-9-]{1,40}');
    if (typeof a.label !== 'string' || !a.label.trim() || a.label.length > 80) errs.push('label must be a non-empty string (<= 80)');
    if (a.group !== 'web' && a.group !== 'google') errs.push('group must be "web" or "google"');
    if (a.default !== undefined && typeof a.default !== 'boolean') errs.push('default must be boolean');
    if (a.notes !== undefined && (typeof a.notes !== 'string' || a.notes.length > 600)) errs.push('notes must be a string (<= 600)');

    if (universal) {
      if (a.url !== undefined) errs.push('universal adapter must not have a url');
      if (a.matches !== undefined && !(Array.isArray(a.matches) && a.matches.length === 0)) errs.push('universal adapter must not have matches');
    } else {
      if (typeof a.url !== 'string' || a.url.length > 2048 || !HTTPS_URL_RE.test(a.url)) errs.push('url must be an https URL');
      if (!Array.isArray(a.matches) || !a.matches.length) errs.push('matches must be a non-empty array');
      else for (var m = 0; m < a.matches.length; m++) {
        if (typeof a.matches[m] !== 'string' || !MATCH_RE.test(a.matches[m])) errs.push('matches[' + m + '] is not a valid https match pattern');
      }
    }

    var writers = universal ? ['react-textarea', 'contenteditable', 'auto'] : ['react-textarea', 'contenteditable'];
    if (writers.indexOf(a.writer) === -1) errs.push('writer must be one of ' + writers.join('|'));

    if (!a.send || typeof a.send !== 'object') errs.push('send must be an object');
    else {
      if (a.send.method !== 'button' && a.send.method !== 'enter') errs.push('send.method must be "button" or "enter"');
      if (typeof a.send.buttonEnableTimeoutMs !== 'number' || !(a.send.buttonEnableTimeoutMs >= 0) || a.send.buttonEnableTimeoutMs > 60000) {
        errs.push('send.buttonEnableTimeoutMs must be a number 0..60000');
      }
    }

    if (!a.selectors || typeof a.selectors !== 'object') errs.push('selectors must be an object');
    else {
      for (var k = 0; k < SELECTOR_KEYS.length; k++) {
        var key = SELECTOR_KEYS[k];
        var list = a.selectors[key];
        if (!isStrArray(list)) { errs.push('selectors.' + key + ' must be an array of strings'); continue; }
        if (list.length > 20) errs.push('selectors.' + key + ' has too many entries');
        if (!universal && (key === 'input' || key === 'answer') && !list.length) errs.push('selectors.' + key + ' must not be empty');
        for (var s = 0; s < list.length; s++) {
          var sel = list[s];
          if (!sel.trim() || sel.length > 300) errs.push('selectors.' + key + '[' + s + '] is empty or too long');
          else if (sel.charAt(0) === '@' && STRUCTURAL_TOKENS.indexOf(sel) === -1) errs.push('selectors.' + key + '[' + s + '] unknown structural token');
        }
      }
    }

    if (typeof a.reasoningHeaderPattern !== 'string' || !compileHeaderPattern(a.reasoningHeaderPattern)) {
      errs.push('reasoningHeaderPattern must be a valid regular expression source (<= 200 chars)');
    }

    var c = a.completion;
    if (!c || typeof c !== 'object') errs.push('completion must be an object');
    else {
      var ck = ['quietMs', 'quietMsDeepThink', 'startTimeoutMs', 'timeoutMs', 'timeoutMsDeepThink'];
      var numsOk = true;
      for (var j = 0; j < ck.length; j++) {
        if (typeof c[ck[j]] !== 'number' || !isFinite(c[ck[j]]) || c[ck[j]] <= 0) {
          errs.push('completion.' + ck[j] + ' must be a positive number');
          numsOk = false;
        }
      }
      if (numsOk) {
        if (c.quietMsDeepThink < c.quietMs) errs.push('completion.quietMsDeepThink must be >= quietMs');
        if (c.timeoutMsDeepThink < c.timeoutMs) errs.push('completion.timeoutMsDeepThink must be >= timeoutMs');
        if (c.startTimeoutMs >= c.timeoutMs) errs.push('completion.startTimeoutMs must be < timeoutMs');
      }
    }

    if (!a.errorPatterns || !isStrArray(a.errorPatterns.busy)) errs.push('errorPatterns.busy must be an array of strings');

    var hc = a.humanCheck;
    if (!hc || typeof hc !== 'object') errs.push('humanCheck must be an object');
    else {
      var hk = ['loginPathPatterns', 'loginSelectors', 'challengeTitlePatterns', 'challengeSelectors'];
      for (var h = 0; h < hk.length; h++) if (!isStrArray(hc[hk[h]])) errs.push('humanCheck.' + hk[h] + ' must be an array of strings');
    }
    return errs;
  }

  /* ------------------------------------------------------------------ *
   * Text
   * ------------------------------------------------------------------ */

  function truncate(text, max) {
    var limit = typeof max === 'number' && max > 0 ? Math.floor(max) : MAX_TEXT;
    if (typeof text !== 'string') return '';
    if (text.length <= limit) return text;
    var cut = limit;
    var code = text.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF) cut -= 1; // do not split a surrogate pair
    return text.slice(0, cut);
  }

  root.Qwen4AdapterCore = {
    VERSION: 1,
    PRESET_IDS: PRESET_IDS,
    MAX_TEXT: MAX_TEXT,
    STRUCTURAL_TOKENS: STRUCTURAL_TOKENS,
    SELECTOR_KEYS: SELECTOR_KEYS,
    createCompletionTracker: createCompletionTracker,
    matchesBusy: matchesBusy,
    detectHumanCheck: detectHumanCheck,
    classifyReasoningHeader: classifyReasoningHeader,
    isRegenerateLabel: isRegenerateLabel,
    isStopLabel: isStopLabel,
    isHashedClass: isHashedClass,
    isStableId: isStableId,
    buildSelectorFromPath: buildSelectorFromPath,
    matchPatternToRegExp: matchPatternToRegExp,
    matchesUrl: matchesUrl,
    validateAdapter: validateAdapter,
    truncate: truncate
  };
})(globalThis);
