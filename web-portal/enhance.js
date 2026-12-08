// Enhances llama-server's native Svelte Web UI with:
// 1) Voice Dictation (Italian/English, Ctrl+M)
// 2) Live Internet access toggle (web_search + web_fetch)
// 3) Local file read/write toggle + workspace folder popover
(function () {
  if (window.__QWEN4_ENHANCED__) return;
  window.__QWEN4_ENHANCED__ = true;

  const state = {
    internet: localStorage.getItem('qwen4_ext_internet') !== '0',
    localWrite: localStorage.getItem('qwen4_ext_write') !== '0',
    workspace: localStorage.getItem('qwen4_ext_ws') || '',
    lang: localStorage.getItem('qwen4_ext_lang') || 'it-IT',
    autoSend: localStorage.getItem('qwen4_ext_autosend') === '1',
    recording: false,
  };

  const origFetch = window.__QWEN4_ORIG_FETCH__ || window.fetch.bind(window);

  // Token di sessione: letto dal meta tag iniettato nell'HTML di GET / (mai incluso in file JS).
  function portalToken() {
    const meta = document.querySelector('meta[name="qwen4-portal-token"]');
    return (meta && meta.getAttribute('content')) || '';
  }

  function syncConfigToServer() {
    origFetch('/_qwen4_ext/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Portal-Token': portalToken() },
      body: JSON.stringify({
        allowInternet: state.internet,
        allowLocalWrite: state.localWrite,
        workspace: state.workspace || undefined,
      }),
    }).catch(() => {});
  }

  // Sync default workspace from portal backend
  origFetch('/_qwen4_ext/status')
    .then((r) => r.json())
    .then((s) => {
      if (!state.workspace && s.workspace) {
        state.workspace = s.workspace;
        localStorage.setItem('qwen4_ext_ws', state.workspace);
      }
      syncConfigToServer();
    })
    .catch(() => {});

  // Fallback fetch hook only if boot.js was not injected before Svelte
  if (!window.__QWEN4_BOOTED__) {
    window.fetch = function (input, init) {
      try {
        const rawUrl = typeof input === 'string' ? input : input?.url || '';
        const u = new URL(rawUrl, window.location.href);
        const method = (init?.method || input?.method || 'GET').toUpperCase();
        const isTools = u.pathname === '/tools';
        const isChat = u.pathname === '/v1/chat/completions' || u.pathname === '/chat/completions';
        if (isTools || (isChat && method === 'POST')) {
          const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
          if (isTools && method === 'POST' && portalToken()) headers.set('X-Portal-Token', portalToken());
          headers.set('X-Qwen4-Internet', state.internet ? '1' : '0');
          headers.set('X-Qwen4-Write', state.localWrite ? '1' : '0');
          if (state.workspace) headers.set('X-Qwen4-Workspace', encodeURIComponent(state.workspace));
          return origFetch(input, { ...(init || {}), headers });
        }
      } catch {}
      return origFetch(input, init);
    };
  }

  // Minimal unobtrusive CSS matching llama-server's native clean aesthetic
  const style = document.createElement('style');
  style.textContent = `
    #qwen4-ext-bar {
      position: fixed;
      bottom: 14px;
      right: 16px;
      z-index: 9999;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.92);
      border: 1px solid rgba(0, 0, 0, 0.10);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
      backdrop-filter: blur(12px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", system-ui, sans-serif;
      font-size: 12px;
      color: #1d1d1f;
    }
    .dark #qwen4-ext-bar, [data-theme="dark"] #qwen4-ext-bar {
      background: rgba(34, 34, 37, 0.92);
      border-color: rgba(255, 255, 255, 0.12);
      color: #f5f5f7;
    }
    .q4-btn {
      display: inline-flex; align-items: center; gap: 5px;
      height: 30px; padding: 0 10px; border-radius: 999px;
      border: 1px solid transparent; background: transparent;
      color: inherit; font-size: 12px; font-weight: 500;
      cursor: pointer; user-select: none;
    }
    a.q4-btn { text-decoration: none; }
    .q4-btn:hover { background: rgba(128, 128, 128, 0.12); }
    .q4-btn.on {
      background: rgba(0, 122, 255, 0.12);
      color: #007aff;
      border-color: rgba(0, 122, 255, 0.25);
    }
    .q4-btn.rec {
      background: #ff3b30 !important;
      color: #ffffff !important;
      border-color: #ff3b30 !important;
    }
    .q4-inline-mic {
      display: inline-flex; align-items: center; justify-content: center;
      width: 32px; height: 32px; border-radius: 999px; border: none;
      background: transparent; color: inherit; cursor: pointer;
      opacity: 0.78; flex-shrink: 0;
    }
    .q4-inline-mic:hover { opacity: 1; background: rgba(128, 128, 128, 0.14); }
    .q4-inline-mic.rec { opacity: 1; background: #ff3b30; color: #fff; }
    #qwen4-ext-toast {
      position: fixed;
      bottom: 58px;
      right: 16px;
      z-index: 10000;
      max-width: 360px;
      padding: 8px 12px;
      border-radius: 12px;
      background: rgba(29, 29, 31, 0.92);
      color: #ffffff;
      font-size: 12.5px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
      display: none;
    }
    #qwen4-ext-popover {
      position: fixed;
      bottom: 58px;
      right: 16px;
      z-index: 10001;
      width: 360px;
      padding: 12px 14px;
      border-radius: 14px;
      background: #ffffff;
      color: #1d1d1f;
      border: 1px solid rgba(0, 0, 0, 0.12);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.14);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", system-ui, sans-serif;
      font-size: 12.5px;
      display: none;
    }
    .dark #qwen4-ext-popover {
      background: #232326;
      color: #f5f5f7;
      border-color: rgba(255, 255, 255, 0.14);
    }
    #qwen4-ext-popover label { display: block; font-weight: 600; margin: 8px 0 4px; }
    #qwen4-ext-popover input[type="text"], #qwen4-ext-popover select {
      width: 100%; padding: 6px 9px; border-radius: 8px;
      border: 1px solid rgba(128, 128, 128, 0.3);
      background: transparent; color: inherit; font-size: 12px;
    }
    #qwen4-ext-popover .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; }
    .q4-save {
      padding: 6px 12px; border-radius: 8px; border: none;
      background: #007aff; color: #fff; font-weight: 600; cursor: pointer; font-size: 12px;
    }
  `;
  document.head.appendChild(style);

  const toast = document.createElement('div');
  toast.id = 'qwen4-ext-toast';
  document.body.appendChild(toast);
  let toastTimer = null;
  function showToast(msg, sticky = false) {
    toast.textContent = msg;
    toast.style.display = msg ? 'block' : 'none';
    if (toastTimer) clearTimeout(toastTimer);
    if (!sticky && msg) {
      toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 3500);
    }
  }

  // Locate llama-server's native chat textarea & write into it cleanly so Svelte reacts
  function findTextarea() {
    const areas = [...document.querySelectorAll('textarea')].filter((el) => el.offsetParent !== null);
    return areas[areas.length - 1] || null;
  }

  function appendToTextarea(text) {
    const ta = findTextarea();
    if (!ta) return false;
    const prev = ta.value || '';
    const next = prev.trim() ? prev.trimEnd() + ' ' + text.trim() : text.trim();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(ta, next);
    else ta.value = next;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    ta.focus();
    return true;
  }

  function triggerSend() {
    const ta = findTextarea();
    if (!ta) return;
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  }

  // Voice Dictation (Web Speech API)
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;

  function syncMicButtons() {
    document.querySelectorAll('[data-q4-mic]').forEach((b) => {
      b.classList.toggle('rec', state.recording);
      b.title = state.recording ? 'Ferma dettatore (Ctrl+M)' : 'Dettatore vocale (Ctrl+M)';
    });
  }

  function toggleMic() {
    if (!SpeechRec) {
      showToast('Usa Edge/Chrome per il microfono integrato oppure premi Win+H (dettatura Windows).');
      return;
    }
    if (state.recording && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SpeechRec();
    recognition.lang = state.lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    let spokeSomething = false;

    recognition.onstart = () => {
      state.recording = true;
      syncMicButtons();
      showToast(`🎙️ In ascolto (${state.lang})... parla ora`, true);
    };
    recognition.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const transcript = ev.results[i][0].transcript;
        if (ev.results[i].isFinal) {
          spokeSomething = true;
          appendToTextarea(transcript);
        } else {
          interim += transcript;
        }
      }
      if (interim) showToast(`🎙️ «${interim}»`, true);
      else showToast(`🎙️ In ascolto (${state.lang})...`, true);
      if (state.autoSend && spokeSomething && !interim) {
        recognition.stop();
        setTimeout(triggerSend, 120);
      }
    };
    recognition.onerror = (ev) => {
      if (ev.error === 'network') {
        showToast('Il browser (es. Brave) blocca Speech API: premi Win+H per la dettatura Windows o apri in Edge/Chrome.');
      } else if (ev.error === 'not-allowed') {
        showToast('Consenti l’accesso al microfono nelle impostazioni del browser.');
      } else {
        showToast(`Microfono: ${ev.error}`);
      }
    };
    recognition.onend = () => {
      state.recording = false;
      syncMicButtons();
      if (toast.textContent.startsWith('🎙️')) showToast('');
    };
    recognition.start();
  }

  // Build compact floating pill bar (bottom-right) + settings popover
  const bar = document.createElement('div');
  bar.id = 'qwen4-ext-bar';
  bar.innerHTML = `
    <button type="button" class="q4-btn" data-q4-mic="1" title="Dettatore vocale (Ctrl+M)">🎙️ Detta</button>
    <button type="button" class="q4-btn" id="q4-btn-web" title="Abilita/disabilita ricerca Internet">🌐 Web</button>
    <button type="button" class="q4-btn" id="q4-btn-local" title="Abilita/disabilita scrittura file locali">💾 Locale</button>
    <a class="q4-btn" id="q4-btn-comm" href="/communication" target="_blank" rel="noopener noreferrer" title="Cruscotto /communication: QWEN4 ⇄ IA web in Brave">🔗 Communication</a>
    <button type="button" class="q4-btn" id="q4-btn-cfg" title="Cartella locale e lingua microfono">⚙️</button>
  `;
  document.body.appendChild(bar);

  const pop = document.createElement('div');
  pop.id = 'qwen4-ext-popover';
  pop.innerHTML = `
    <div style="font-weight:700;font-size:13px;">Impostazioni Qwen4 Locale</div>
    <label for="q4-ws-in">Cartella scrittura/lettura locale</label>
    <input type="text" id="q4-ws-in" placeholder="C:\\path\\to\\your\\workspace" />
    <label for="q4-lang-in">Lingua dettatore vocale</label>
    <select id="q4-lang-in">
      <option value="it-IT">Italiano (it-IT)</option>
      <option value="en-US">English (en-US)</option>
    </select>
    <div class="row">
      <label style="display:inline-flex;align-items:center;gap:6px;margin:0;font-weight:400;cursor:pointer;">
        <input type="checkbox" id="q4-autosend-in" /> Invia a fine frase
      </label>
      <button type="button" class="q4-save" id="q4-save-cfg">Salva</button>
    </div>
  `;
  document.body.appendChild(pop);

  const btnWeb = document.getElementById('q4-btn-web');
  const btnLocal = document.getElementById('q4-btn-local');
  const btnCfg = document.getElementById('q4-btn-cfg');
  const wsIn = document.getElementById('q4-ws-in');
  const langIn = document.getElementById('q4-lang-in');
  const autoSendIn = document.getElementById('q4-autosend-in');

  function syncButtons() {
    btnWeb.classList.toggle('on', state.internet);
    btnLocal.classList.toggle('on', state.localWrite);
    syncMicButtons();
  }
  syncButtons();

  bar.querySelector('[data-q4-mic]').addEventListener('click', toggleMic);
  btnWeb.addEventListener('click', () => {
    state.internet = !state.internet;
    localStorage.setItem('qwen4_ext_internet', state.internet ? '1' : '0');
    syncButtons();
    syncConfigToServer();
    showToast(state.internet ? '🌐 Internet ATTIVO per Qwen4' : '🌐 Internet disattivato');
  });
  btnLocal.addEventListener('click', () => {
    state.localWrite = !state.localWrite;
    localStorage.setItem('qwen4_ext_write', state.localWrite ? '1' : '0');
    syncButtons();
    syncConfigToServer();
    showToast(state.localWrite ? '💾 Scrittura file locali ATTIVA' : '💾 Scrittura locale disattivata (solo lettura)');
  });
  btnCfg.addEventListener('click', () => {
    const open = pop.style.display === 'block';
    if (!open) {
      wsIn.value = state.workspace;
      langIn.value = state.lang;
      autoSendIn.checked = state.autoSend;
      pop.style.display = 'block';
    } else {
      pop.style.display = 'none';
    }
  });
  document.getElementById('q4-save-cfg').addEventListener('click', async () => {
    const ws = wsIn.value.trim();
    state.lang = langIn.value;
    state.autoSend = autoSendIn.checked;
    localStorage.setItem('qwen4_ext_lang', state.lang);
    localStorage.setItem('qwen4_ext_autosend', state.autoSend ? '1' : '0');
    if (ws) {
      const r = await origFetch('/_qwen4_ext/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Portal-Token': portalToken() },
        body: JSON.stringify({ workspace: ws }),
      }).then((x) => x.json()).catch(() => ({ ok: false }));
      if (r.ok) {
        state.workspace = r.workspace;
        localStorage.setItem('qwen4_ext_ws', state.workspace);
        showToast(`✔ Cartella impostata: ${state.workspace}`);
      } else {
        showToast(`✖ ${r.error || 'Errore cartella locale'}`);
      }
    } else {
      showToast('✔ Impostazioni salvate');
    }
    pop.style.display = 'none';
  });

  // Also inject a sleek native mic button directly inside llama-server's composer pill next to Send
  function injectInlineMic() {
    const ta = findTextarea();
    if (!ta) return;
    const form = ta.closest('form') || ta.parentElement?.parentElement;
    if (!form || form.querySelector('.q4-inline-mic')) return;
    const submitBtn = form.querySelector('button[type="submit"]') || form.querySelector('button:last-of-type');
    if (!submitBtn || !submitBtn.parentElement) return;
    const mic = document.createElement('button');
    mic.type = 'button';
    mic.className = 'q4-inline-mic';
    mic.setAttribute('data-q4-mic', '1');
    mic.title = 'Dettatore vocale (Ctrl+M)';
    mic.setAttribute('aria-label', 'Dettatore vocale');
    mic.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>`;
    mic.addEventListener('click', toggleMic);
    submitBtn.parentElement.insertBefore(mic, submitBtn);
    syncMicButtons();
  }

  const mo = new MutationObserver(() => injectInlineMic());
  mo.observe(document.body, { childList: true, subtree: true });
  setTimeout(injectInlineMic, 400);
  setTimeout(injectInlineMic, 1200);

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      toggleMic();
    }
  });
})();
