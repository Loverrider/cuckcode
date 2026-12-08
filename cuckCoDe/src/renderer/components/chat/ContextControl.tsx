import { SquarePen, Zap } from 'lucide-react';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { Popover } from '../ui/Popover';

const PARTS: Array<{ key: 'system' | 'vault' | 'history' | 'tools'; label: string }> = [
  { key: 'system', label: 'Sistema' },
  { key: 'vault', label: 'Vault' },
  { key: 'history', label: 'Conversazione' },
  { key: 'tools', label: 'Output dei tool' },
];

const nf = new Intl.NumberFormat('it-IT', { useGrouping: 'always' });

function toneFor(pct: number): 'red' | 'amber' | 'accent' {
  return pct >= 90 ? 'red' : pct >= 70 ? 'amber' : 'accent';
}

function Ring({ pct }: { pct: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r={r} className="ring-track" />
      <circle cx="9" cy="9" r={r} className={cx('ring-value', `ring-${toneFor(pct)}`)} strokeDasharray={`${(c * pct) / 100} ${c}`} transform="rotate(-90 9 9)" />
    </svg>
  );
}

/** Context ring + percentage in the composer; opens the usage popover (ARCHITECTURE.md §8.3). */
export function ContextControl() {
  const ctx = useStore((s) => s.agent.context);
  const running = useStore((s) => s.agent.running);
  const newChat = useStore((s) => s.newChat);
  const toast = useStore((s) => s.toast);
  const pct = Math.max(0, Math.min(100, ctx.pct));
  const threshold = ctx.threshold ?? 0.72;
  const parts = ctx.breakdown ? PARTS.filter((p) => ctx.breakdown![p.key] > 0) : [];

  return (
    <Popover
      placement="top-start"
      panelRole="dialog"
      panelLabel="Uso del contesto"
      panelTestId="context-popover"
      panelClassName="ctx-pop"
      trigger={({ toggle, open, ...aria }) => (
        <button
          type="button"
          className={cx('ctx-btn', open && 'is-open')}
          data-testid="context-button"
          aria-label={`Contesto al ${Math.round(pct)}%: mostra i dettagli`}
          title={`Contesto: ${nf.format(ctx.used)} / ${nf.format(ctx.max)} token`}
          onClick={toggle}
          {...aria}
        >
          <Ring pct={pct} />
          <span className="ctx-pct mono">{Math.round(pct)}%</span>
        </button>
      )}
    >
      {(close) => (
        <div className="ctx">
          <div className="ctx-head">
            <span className="ctx-big">{Math.round(pct)}%</span>
            <span className="ctx-used mono">
              {nf.format(ctx.used)} / {nf.format(ctx.max)} token
            </span>
          </div>
          <div className="ctx-meter" role="img" aria-label={`${Math.round(pct)}% del contesto usato, compattazione al ${Math.round(threshold * 100)}%`}>
            <span className={cx('ctx-meter-fill', `fill-${toneFor(pct)}`)} style={{ width: `${pct}%` }} />
            <span className="ctx-tick" style={{ left: `${threshold * 100}%` }} />
          </div>
          {parts.length > 0 && (
            <ul className="ctx-parts" aria-label="Composizione del contesto">
              {parts.map((p) => {
                const v = ctx.breakdown![p.key];
                return (
                  <li key={p.key} className="ctx-part">
                    <span className="ctx-part-label">{p.label}</span>
                    <span className="ctx-part-bar" aria-hidden="true">
                      <span style={{ width: `${Math.min(100, (v / Math.max(1, ctx.max)) * 100)}%` }} />
                    </span>
                    <span className="ctx-part-val mono">{nf.format(v)}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="ctx-note">
            Compattazione automatica al {Math.round(threshold * 100)}% · {ctx.compactions === 1 ? '1 compattazione effettuata' : `${ctx.compactions} compattazioni effettuate`}
          </p>
          <div className="ctx-actions">
            <Button
              icon={Zap}
              disabled={running}
              title={running ? 'Disponibile quando l’agente ha finito' : 'Riassume la conversazione per liberare contesto'}
              onClick={() => {
                close();
                api.agent.compact().catch((e: unknown) => toast('error', cleanError(e)));
              }}
            >
              Compatta ora
            </Button>
            <Button
              icon={SquarePen}
              onClick={() => {
                close();
                void newChat();
              }}
            >
              Nuova chat
            </Button>
          </div>
        </div>
      )}
    </Popover>
  );
}
