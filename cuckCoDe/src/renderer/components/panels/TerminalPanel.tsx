import { Eraser, Square } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { shortPath } from '../../lib/format';
import { hasExited, useStore } from '../../lib/store';
import { IconButton } from '../ui/IconButton';

export function TerminalPanel({ active }: { active: boolean }) {
  const chunks = useStore((s) => s.terminal);
  const activeRun = useStore((s) => s.activeRun);
  const root = useStore((s) => s.workspace?.root);
  const append = useStore((s) => s.termAppend);
  const clear = useStore((s) => s.termClear);
  const setActiveRun = useStore((s) => s.setActiveRun);
  const toast = useStore((s) => s.toast);
  const [cmd, setCmd] = useState('');
  const out = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const hist = useRef<string[]>([]);
  const histIdx = useRef(-1);
  const stick = useRef(true);

  useLayoutEffect(() => {
    const el = out.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chunks, active]);

  const run = async () => {
    const c = cmd.trim();
    if (!c || activeRun) return;
    hist.current.unshift(c);
    histIdx.current = -1;
    setCmd('');
    stick.current = true;
    append('input', `PS> ${c}\n`);
    try {
      const { id } = await api.terminal.run(c);
      if (!hasExited(id)) setActiveRun(id);
    } catch (e) {
      append('stderr', `${cleanError(e)}\n`);
      toast('error', cleanError(e));
    }
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void run();
    } else if (e.key === 'ArrowUp' && hist.current.length) {
      e.preventDefault();
      histIdx.current = Math.min(histIdx.current + 1, hist.current.length - 1);
      setCmd(hist.current[histIdx.current]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      histIdx.current = Math.max(histIdx.current - 1, -1);
      setCmd(histIdx.current >= 0 ? hist.current[histIdx.current] : '');
    }
  };

  return (
    <div className="terminal">
      <div className="panel-bar">
        <span className="panel-bar-title mono truncate" title={root}>
          {root ? shortPath(root, 3) : 'Nessuna cartella'}
        </span>
        <IconButton icon={Square} label="Termina comando" className="mini" tone="danger" disabled={!activeRun} onClick={() => activeRun && void api.terminal.kill(activeRun)} />
        <IconButton icon={Eraser} label="Pulisci terminale" className="mini" onClick={clear} />
      </div>
      <div
        className="term-out mono selectable"
        ref={out}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        onClick={() => !window.getSelection()?.toString() && input.current?.focus()}
      >
        {chunks.length === 0 && <span className="t-system">Esegui un comando PowerShell nella cartella del workspace.</span>}
        {chunks.map((c) => (
          <span key={c.key} className={`t-${c.stream}`}>
            {c.data}
          </span>
        ))}
      </div>
      <div className="term-input">
        <span className="term-prompt mono" aria-hidden="true">
          PS&gt;
        </span>
        <input
          ref={input}
          className="term-field mono selectable"
          value={cmd}
          disabled={!!activeRun}
          placeholder={activeRun ? 'Comando in esecuzione…' : 'Scrivi un comando e premi Invio'}
          aria-label="Comando PowerShell"
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={onKey}
        />
      </div>
    </div>
  );
}
