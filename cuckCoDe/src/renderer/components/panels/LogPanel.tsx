import { Copy, Eraser } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../../lib/store';
import { IconButton } from '../ui/IconButton';

export function LogPanel({ active }: { active: boolean }) {
  const logs = useStore((s) => s.logs);
  const clearLogs = useStore((s) => s.clearLogs);
  const toast = useStore((s) => s.toast);
  const ref = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [logs, follow, active]);

  const copy = () =>
    void navigator.clipboard.writeText(logs.join('\n')).then(() => toast('success', 'Log copiato negli appunti.'));

  return (
    <div className="logs">
      <div className="panel-bar">
        <span className="panel-bar-title">
          {logs.length} righe{!follow && ' · scorrimento in pausa'}
        </span>
        <IconButton icon={Copy} label="Copia log" className="mini" disabled={logs.length === 0} onClick={copy} />
        <IconButton icon={Eraser} label="Pulisci log" className="mini" onClick={() => void clearLogs()} />
      </div>
      <div
        className="log-out mono selectable"
        ref={ref}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
      >
        {logs.length === 0 ? <span className="t-system">Nessun log. Avvia llama-server per vedere l’output.</span> : logs.map((l, i) => <div key={i} className={/error|fail|errore/i.test(l) ? 'log-line log-error' : 'log-line'}>{l}</div>)}
      </div>
    </div>
  );
}
