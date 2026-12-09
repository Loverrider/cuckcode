import {
  ArrowUp,
  Bookmark,
  BookOpen,
  CircleCheck,
  Clock,
  Code2,
  Compass,
  CornerDownLeft,
  Cpu,
  FastForward,
  FileText,
  Gamepad2,
  Globe,
  Layers,
  ListChecks,
  MessageSquare,
  Mic,
  Search,
  Shield,
  Square,
  SquarePen,
  Target,
  Terminal,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { VaultArea, VaultNoteSuggestion } from '../../../shared/types';
import { SLASH_COMMANDS, type SlashCommand } from '../../../shared/modes';
import { api } from '../../lib/api';
import { startMicRecorder, type RecorderSession } from '../../lib/audio-recorder';
import { cleanError } from '../../lib/errors';
import { dirname, displayNoteTitle } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Ic } from '../ui/Ic';
import { ContextControl } from './ContextControl';

const AREA_META: Record<VaultArea, { label: string; icon: LucideIcon }> = {
  web: { label: 'Web', icon: Globe },
  codice: { label: 'Codice', icon: Code2 },
  sicurezza: { label: 'Sicurezza', icon: Shield },
  agenti: { label: 'Agenti', icon: Layers },
  ai: { label: 'AI', icon: Cpu },
  giochi: { label: 'Giochi', icon: Gamepad2 },
  altro: { label: 'Altro', icon: FileText },
};

const SLASH_META: Record<string, { icon: LucideIcon; badge: string }> = {
  '/goal': { icon: Target, badge: 'Autonomo' },
  '/no-question': { icon: FastForward, badge: 'Zero domande' },
  '/plan': { icon: ListChecks, badge: 'Sola lettura' },
  '/approve': { icon: CircleCheck, badge: 'Azione' },
  '/ask': { icon: MessageSquare, badge: 'Sola lettura' },
  '/review': { icon: Search, badge: 'Sola lettura' },
  '/debug': { icon: Wrench, badge: 'Fix' },
  '/grill-me': { icon: Compass, badge: 'Sola lettura' },
  '/remember': { icon: Bookmark, badge: 'Memoria' },
  '/compact': { icon: Zap, badge: 'Contesto' },
  '/clear': { icon: SquarePen, badge: 'Chat' },
  '/stop': { icon: Square, badge: 'Arresto' },
};

function noteFolder(path: string): string {
  const dir = dirname(path);
  if (!dir) return 'Radice vault';
  const parts = dir.split('/').filter(Boolean);
  return parts.length > 2 ? `${parts[0]} › … › ${parts[parts.length - 1]}` : parts.join(' › ');
}

function PaletteFooter() {
  return (
    <div className="palette-foot" aria-hidden="true">
      <span className="palette-hint">
        <kbd className="kbd">↑</kbd>
        <kbd className="kbd">↓</kbd>
        <span>Naviga</span>
      </span>
      <span className="palette-hint">
        <kbd className="kbd">↵</kbd>
        <span>Inserisci</span>
      </span>
      <span className="palette-hint">
        <kbd className="kbd">Tab</kbd>
        <span>Completa</span>
      </span>
      <span className="palette-hint">
        <kbd className="kbd">Esc</kbd>
        <span>Chiudi</span>
      </span>
    </div>
  );
}

export function Composer() {
  const agent = useStore((s) => s.agent);
  const submit = useStore((s) => s.submit);
  const stopAgent = useStore((s) => s.stopAgent);
  const removeQueued = useStore((s) => s.removeQueued);
  const clearQueue = useStore((s) => s.clearQueue);
  const toast = useStore((s) => s.toast);
  const voiceStatus = useStore((s) => s.voiceStatus);
  const composerDraft = useStore((s) => s.composerDraft);
  const queue = agent.queue ?? [];
  const [text, setText] = useState('');
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [caret, setCaret] = useState(0);
  const [wikiDismissed, setWikiDismissed] = useState(false);
  const [suggestions, setSuggestions] = useState<VaultNoteSuggestion[]>([]);
  const [voicePhase, setVoicePhase] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [voiceSec, setVoiceSec] = useState(0);
  const recorderRef = useRef<RecorderSession | null>(null);
  const voiceTimerRef = useRef<number | null>(null);
  const textRef = useRef(text);
  const caretRef = useRef(caret);
  textRef.current = text;
  caretRef.current = caret;
  const ta = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const history = useRef<string[]>([]);
  const histIdx = useRef(-1);
  const undoStack = useRef<Array<{ text: string; caret: number }>>([]);
  const redoStack = useRef<Array<{ text: string; caret: number }>>([]);
  const lastEditAt = useRef(0);

  const pushUndo = useCallback((snapText: string, snapCaret: number) => {
    const stack = undoStack.current;
    const prev = stack[stack.length - 1];
    if (prev && prev.text === snapText) return;
    stack.push({ text: snapText, caret: snapCaret });
    if (stack.length > 100) stack.shift();
    redoStack.current.length = 0;
  }, []);

  const restoreSnap = useCallback((snap: { text: string; caret: number }) => {
    setText(snap.text);
    setCaret(snap.caret);
    setSel(0);
    setDismissed(false);
    setWikiDismissed(false);
    histIdx.current = -1;
    lastEditAt.current = 0;
    requestAnimationFrame(() => {
      ta.current?.focus();
      ta.current?.setSelectionRange(snap.caret, snap.caret);
    });
  }, []);

  const applyProgrammatic = useCallback(
    (nextText: string, nextCaret = nextText.length, opts: { resetHist?: boolean } = {}) => {
      const curCaret = ta.current ? ta.current.selectionStart : caretRef.current;
      if (nextText !== textRef.current) pushUndo(textRef.current, curCaret);
      setText(nextText);
      setCaret(nextCaret);
      setSel(0);
      setDismissed(false);
      setWikiDismissed(false);
      if (opts.resetHist !== false) histIdx.current = -1;
      lastEditAt.current = 0;
      requestAnimationFrame(() => {
        ta.current?.focus();
        ta.current?.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [pushUndo],
  );

  useEffect(() => {
    if (!composerDraft) return;
    applyProgrammatic(composerDraft.text, composerDraft.text.length);
  }, [composerDraft, applyProgrammatic]);

  // "/" autocomplete: a slash token at start of input or after whitespace, right before the caret.
  const slash = useMemo(() => {
    if (dismissed) return null;
    const m = /(?:^|\s)(\/[a-z-]*)$/i.exec(text.slice(0, caret));
    if (!m) return null;
    const query = m[1];
    const q = query.toLowerCase();
    const list = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
    if (list.length === 0 || (list.length === 1 && list[0].cmd === q)) return null;
    return { start: caret - query.length, query, matches: list };
  }, [text, caret, dismissed]);

  // "[[" autocomplete: the unclosed "[[query" immediately before the caret (works anywhere in the message).
  const wiki = useMemo(() => {
    if (wikiDismissed) return null;
    const m = /\[\[([^[\]\n|#]*)$/.exec(text.slice(0, caret));
    return m ? { start: caret - m[0].length, query: m[1] } : null;
  }, [text, caret, wikiDismissed]);
  const wikiQuery = wiki ? wiki.query : null;
  useEffect(() => {
    if (wikiQuery === null) {
      setSuggestions([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      Promise.resolve()
        .then(() => api.vault.suggest(wikiQuery))
        .then((r) => alive && setSuggestions(r.slice(0, 8)))
        .catch(() => alive && setSuggestions([]));
    }, 80);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [wikiQuery]);

  // If both patterns match simultaneously, the trigger closest to the cursor wins.
  const rawWikiOpen = wiki !== null && suggestions.length > 0;
  const rawSlashOpen = slash !== null;
  const wikiOpen = rawWikiOpen && (!rawSlashOpen || wiki.start >= slash.start);
  const popoverOpen = rawSlashOpen && !wikiOpen;
  const matches: SlashCommand[] = slash?.matches ?? [];
  const active = Math.min(sel, Math.max(0, matches.length - 1));
  const wikiActive = Math.min(sel, Math.max(0, suggestions.length - 1));

  useEffect(() => {
    if (!popoverOpen && !wikiOpen) return;
    listRef.current?.querySelector<HTMLElement>('.palette-item.is-active')?.scrollIntoView({ block: 'nearest' });
  }, [active, wikiActive, popoverOpen, wikiOpen]);

  useEffect(() => ta.current?.focus(), []);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 19 * 10 + 4)}px`;
  }, [text]);

  const change = (v: string, nextCaret?: number) => {
    const now = Date.now();
    const cur = textRef.current;
    const curCaret = ta.current ? ta.current.selectionStart : caretRef.current;
    const delta = Math.abs(v.length - cur.length);
    const boundary = delta > 1 || now - lastEditAt.current > 450 || /\s$/.test(v) !== /\s$/.test(cur);
    if (v !== cur && boundary) pushUndo(cur, curCaret);
    lastEditAt.current = now;
    setText(v);
    if (nextCaret !== undefined) setCaret(nextCaret);
    setSel(0);
    setDismissed(false);
    setWikiDismissed(false);
    histIdx.current = -1;
  };

  const stopVoiceTimer = () => {
    if (voiceTimerRef.current !== null) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
  };

  const insertDictated = useCallback((dictated: string) => {
    const clean = dictated.trim();
    if (!clean) return;
    const cur = textRef.current;
    const el = ta.current;
    const from = el ? el.selectionStart : caretRef.current;
    const to = el ? el.selectionEnd : caretRef.current;
    const before = cur.slice(0, from);
    const after = cur.slice(to);
    const leadSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const trailSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
    const next = `${before}${leadSpace}${clean}${trailSpace}${after}`;
    const pos = before.length + leadSpace.length + clean.length;
    applyProgrammatic(next, pos);
  }, [applyProgrammatic]);

  const toggleVoice = useCallback(async () => {
    if (voicePhase === 'transcribing') return;
    if (voicePhase === 'recording') {
      stopVoiceTimer();
      const rec = recorderRef.current;
      recorderRef.current = null;
      setVoiceLevel(0);
      if (!rec) {
        setVoicePhase('idle');
        return;
      }
      setVoicePhase('transcribing');
      try {
        const { wavBase64, durationMs } = await rec.stop();
        if (durationMs < 250) {
          toast('info', 'Registrazione troppo breve: tieni attivo il microfono mentre parli.');
          return;
        }
        const res = await api.voice.transcribe(wavBase64, { lang: 'it', correct: true });
        if (!res.text) {
          toast('info', 'Nessun parlato rilevato nella registrazione.');
          return;
        }
        insertDictated(res.text);
        toast('success', res.corrected ? 'Dettatura trascritta e corretta.' : 'Dettatura trascritta.');
      } catch (err) {
        toast('error', cleanError(err));
      } finally {
        setVoicePhase('idle');
      }
      return;
    }

    if (voiceStatus && !voiceStatus.available) {
      toast('warn', voiceStatus.reason ?? 'Motore vocale offline non disponibile.');
      return;
    }
    try {
      const rec = await startMicRecorder((lvl) => setVoiceLevel(lvl));
      recorderRef.current = rec;
      setVoiceSec(0);
      setVoicePhase('recording');
      const t0 = Date.now();
      voiceTimerRef.current = window.setInterval(() => setVoiceSec(Math.floor((Date.now() - t0) / 1000)), 250);
    } catch (err) {
      toast('error', `Microfono non disponibile: ${cleanError(err)}`);
    }
  }, [voicePhase, voiceStatus, toast, insertDictated]);

  useEffect(() => {
    const onShortcut = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        void toggleVoice();
      } else if (e.key === 'Escape' && voicePhase === 'recording') {
        e.preventDefault();
        stopVoiceTimer();
        recorderRef.current?.cancel();
        recorderRef.current = null;
        setVoiceLevel(0);
        setVoicePhase('idle');
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [toggleVoice, voicePhase]);

  useEffect(
    () => () => {
      stopVoiceTimer();
      recorderRef.current?.cancel();
    },
    [],
  );

  const insertWiki = (s: VaultNoteSuggestion) => {
    if (!wiki) return;
    const before = text.slice(0, wiki.start);
    const rest = text.slice(caret);
    const tail = rest.startsWith(']]') ? rest.slice(2) : rest;
    const needsSpace = !tail.startsWith(' ');
    const insert = `[[${s.title}]]${needsSpace ? ' ' : ''}`;
    const pos = before.length + insert.length;
    applyProgrammatic(before + insert + tail, pos);
  };

  /** "[[" button: inserts the trigger at the current cursor position (or dismisses if already open). */
  const insertWikiTrigger = () => {
    if (wikiOpen) {
      setWikiDismissed(true);
      ta.current?.focus();
      return;
    }
    const el = ta.current;
    const from = el ? el.selectionStart : caret;
    const to = el ? el.selectionEnd : caret;
    applyProgrammatic(text.slice(0, from) + '[[' + text.slice(to), from + 2);
  };

  const complete = (c: SlashCommand) => {
    if (!slash) return;
    const before = text.slice(0, slash.start);
    const rest = text.slice(caret);
    const needsSpace = !rest.startsWith(' ');
    const insert = `${c.cmd}${needsSpace ? ' ' : ''}`;
    const pos = before.length + insert.length + (needsSpace ? 0 : 1);
    applyProgrammatic(before + insert + rest, pos);
    setDismissed(true);
  };

  const send = () => {
    const t = text.trim();
    if (!t) return;
    history.current.unshift(t);
    history.current.length = Math.min(history.current.length, 50);
    pushUndo(text, ta.current ? ta.current.selectionStart : text.length);
    lastEditAt.current = 0;
    setText('');
    setCaret(0);
    setSel(0);
    setDismissed(false);
    setWikiDismissed(false);
    histIdx.current = -1;
    void submit(t);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        const prev = undoStack.current.pop();
        if (prev) {
          e.preventDefault();
          redoStack.current.push({ text: textRef.current, caret: e.currentTarget.selectionStart });
          restoreSnap(prev);
        }
        return;
      }
      if (k === 'y' || (k === 'z' && e.shiftKey)) {
        const next = redoStack.current.pop();
        if (next) {
          e.preventDefault();
          undoStack.current.push({ text: textRef.current, caret: e.currentTarget.selectionStart });
          restoreSnap(next);
        }
        return;
      }
    }
    if (wikiOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((wikiActive + (e.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey)) {
        e.preventDefault();
        insertWiki(suggestions[wikiActive]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setWikiDismissed(true);
        return;
      }
    }
    if (popoverOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey)) {
        e.preventDefault();
        complete(matches[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === 'ArrowUp' && (text === '' || histIdx.current >= 0) && history.current.length) {
      e.preventDefault();
      histIdx.current = Math.min(histIdx.current + 1, history.current.length - 1);
      const next = history.current[histIdx.current];
      applyProgrammatic(next, next.length, { resetHist: false });
    } else if (e.key === 'ArrowDown' && histIdx.current >= 0) {
      e.preventDefault();
      histIdx.current -= 1;
      const next = histIdx.current >= 0 ? history.current[histIdx.current] : '';
      applyProgrammatic(next, next.length, { resetHist: false });
    }
  };

  const slashQuery = slash?.query ?? '';

  return (
    <div className="composer">
      {queue.length > 0 && (
        <section className="queue-strip" data-testid="queue-strip" aria-label="Coda messaggi">
          <div className="queue-head">
            <Ic icon={Clock} size={13} className="queue-head-icon" />
            <span className="queue-head-title">In coda</span>
            <span className="queue-count mono">{queue.length}</span>
            <button type="button" className="queue-clear" onClick={clearQueue}>
              Svuota
            </button>
          </div>
          <ul className="queue-list">
            {queue.map((q, idx) => (
              <li key={q.id} className="queue-item" data-testid="queue-item">
                <span className="queue-idx mono">{idx + 1}.</span>
                <span className="queue-text truncate" title={q.text}>
                  {q.text}
                </span>
                <button
                  type="button"
                  className="queue-remove"
                  aria-label="Rimuovi messaggio dalla coda"
                  title="Rimuovi dalla coda"
                  onClick={() => removeQueued(q.id)}
                >
                  <Ic icon={X} size={12} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="composer-box" data-testid="composer">
        {popoverOpen && (
          <div className="cmd-palette" data-testid="slash-menu">
            <div className="palette-head">
              <Ic icon={Terminal} size={13} className="palette-head-icon" />
              <span className="palette-head-title">Comandi rapidi</span>
              {slashQuery.length > 1 && <span className="palette-query mono">{slashQuery}</span>}
              <span className="palette-count">{matches.length === 1 ? '1 comando' : `${matches.length} comandi`}</span>
            </div>
            <ul ref={listRef} className="palette-list" role="listbox" aria-label="Comandi">
              {matches.map((c, i) => {
                const meta = SLASH_META[c.cmd] ?? { icon: Terminal, badge: 'Comando' };
                const isSel = i === active;
                return (
                  <li key={c.cmd} role="option" aria-selected={isSel}>
                    <button
                      type="button"
                      tabIndex={-1}
                      className={cx('palette-item', isSel && 'is-active')}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setSel(i)}
                      onClick={() => complete(c)}
                    >
                      <span className="palette-icon" aria-hidden="true">
                        <Ic icon={meta.icon} size={14} />
                      </span>
                      <span className="palette-main">
                        <span className="palette-cmd-line truncate">
                          <span className="palette-cmd mono">{c.cmd}</span>
                          {c.args && <span className="palette-args mono">{c.args}</span>}
                        </span>
                        <span className="palette-sub truncate">{c.description}</span>
                      </span>
                      <span className="palette-end">
                        <span className="palette-badge">{meta.badge}</span>
                        <span className="palette-enter" aria-hidden="true">
                          <Ic icon={CornerDownLeft} size={11} />
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <PaletteFooter />
          </div>
        )}
        {wikiOpen && (
          <div className="cmd-palette wikilink-menu" data-testid="wikilink-menu">
            <div className="palette-head">
              <Ic icon={BookOpen} size={13} className="palette-head-icon" />
              <span className="palette-head-title">Richiama nota dal Vault</span>
              {wikiQuery && <span className="palette-query mono">[[{wikiQuery}</span>}
              <span className="palette-count">{suggestions.length === 1 ? '1 nota' : `${suggestions.length} note`}</span>
            </div>
            <ul ref={listRef} className="palette-list" role="listbox" aria-label="Note del vault">
              {suggestions.map((s, i) => {
                const area = AREA_META[s.area] ?? AREA_META.altro;
                const isSel = i === wikiActive;
                const cleanTitle = displayNoteTitle(s.title);
                const folder = noteFolder(s.path);
                return (
                  <li key={s.path} role="option" aria-selected={isSel}>
                    <button
                      type="button"
                      tabIndex={-1}
                      className={cx('palette-item', isSel && 'is-active')}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setSel(i)}
                      onClick={() => insertWiki(s)}
                    >
                      <span className="palette-icon" aria-hidden="true">
                        <Ic icon={area.icon} size={14} />
                      </span>
                      <span className="palette-main">
                        <span className="palette-title truncate" title={s.title}>
                          {cleanTitle}
                        </span>
                        <span className="palette-sub truncate" title={s.path}>
                          {folder}
                        </span>
                      </span>
                      <span className="palette-end">
                        <span className="palette-badge">{area.label}</span>
                        <span className="palette-enter" aria-hidden="true">
                          <Ic icon={CornerDownLeft} size={11} />
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <PaletteFooter />
          </div>
        )}
        <textarea
          ref={ta}
          data-testid="composer-input"
          className="composer-input selectable"
          rows={1}
          value={text}
          placeholder={agent.running ? 'Scrivi per mettere in coda… (/stop o Esc per fermare)' : 'Scrivi a Qwen4… (/ per i comandi, [[ per le note)'}
          aria-label="Messaggio per l’agente"
          onChange={(e) => {
            change(e.target.value, e.target.selectionStart);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onClick={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyUp={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />
        <div className="composer-controls">
          <button
            type="button"
            className={cx('wiki-btn', wikiOpen && 'is-open')}
            data-testid="wikilink-trigger"
            aria-label="Collega una nota del vault ([[)"
            aria-expanded={wikiOpen}
            title="Richiama una nota dal Vault ([[)"
            onClick={insertWikiTrigger}
          >
            <Ic icon={BookOpen} size={13} />
            <span className="mono">[[</span>
          </button>
          <ContextControl />
          <button
            type="button"
            className={cx('mic-btn', voicePhase === 'recording' && 'is-rec', voicePhase === 'transcribing' && 'is-busy')}
            data-testid="voice-btn"
            aria-label={voicePhase === 'recording' ? 'Ferma dettatura e trascrivi (Ctrl+M)' : 'Dettatore vocale offline con correzione AI (Ctrl+M)'}
            aria-pressed={voicePhase === 'recording'}
            title={
              voicePhase === 'recording'
                ? 'Ferma e trascrivi (Ctrl+M · Esc annulla)'
                : voicePhase === 'transcribing'
                  ? 'Trascrizione offline e correzione AI…'
                  : 'Dettatore vocale offline + correzione AI (Ctrl+M)'
            }
            disabled={voicePhase === 'transcribing'}
            onClick={() => void toggleVoice()}
          >
            {voicePhase === 'transcribing' ? (
              <>
                <span className="spinner" aria-hidden="true" />
                <span>Correggo…</span>
              </>
            ) : voicePhase === 'recording' ? (
              <>
                <span className="mic-bars" aria-hidden="true">
                  <span style={{ transform: `scaleY(${0.35 + voiceLevel * 0.65})` }} />
                  <span style={{ transform: `scaleY(${0.5 + voiceLevel * 0.5})` }} />
                  <span style={{ transform: `scaleY(${0.3 + voiceLevel * 0.7})` }} />
                </span>
                <span className="mono">{`${Math.floor(voiceSec / 60)}:${String(voiceSec % 60).padStart(2, '0')}`}</span>
              </>
            ) : (
              <Ic icon={Mic} size={14} />
            )}
          </button>
          <span className="composer-fill" />
          {agent.running ? (
            <div className="composer-actions">
              {text.trim() && (
                <button type="button" className="send-btn" data-testid="queue-send-btn" aria-label="Accoda messaggio (Invio)" title="Accoda messaggio (Invio)" onClick={send}>
                  <Ic icon={ArrowUp} />
                </button>
              )}
              <button type="button" className="send-btn is-stop" aria-label="Ferma (Esc)" title="Ferma (Esc)" onClick={stopAgent}>
                <Ic icon={Square} size={14} />
              </button>
            </div>
          ) : (
            <button type="button" className="send-btn" aria-label="Invia (Invio)" title="Invia (Invio)" disabled={!text.trim()} onClick={send}>
              <Ic icon={ArrowUp} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
