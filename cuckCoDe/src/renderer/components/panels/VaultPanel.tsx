import { Check, Eye, EyeOff, Pin, PinOff, RefreshCw, Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { LessonDraft, VaultChannel, VaultInjection, VaultSearchHit } from '../../../shared/types';
import { formatSemanticStatus } from '../../../shared/vault-semantic';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { basename, shortPath } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';
import { OpenInObsidian } from '../ui/OpenInObsidian';
import { Switch } from '../ui/Switch';

const nf = new Intl.NumberFormat('it-IT', { useGrouping: 'always' });
const fmt = (n: number) => nf.format(n);

const CHANNEL_LABEL: Record<VaultChannel, string> = { quality: 'Qualità', errors: 'Errori', spec: 'Spec' };
const SOURCE_LABEL: Record<LessonDraft['source'], string> = {
  'error-fixed': 'Errore risolto',
  'goal-complete': 'Goal completato',
  'model-proposal': 'Proposta del modello',
  compaction: 'Compattazione',
};

function Block({ title, actions, children, testId }: { title: string; actions?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="vp-block" data-testid={testId}>
      <header className="vp-head">
        <h3>{title}</h3>
        {actions}
      </header>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------ linked vault + counters
function LinkedVault() {
  const info = useStore((s) => s.vaultInfo);
  const startLink = useStore((s) => s.startLinkVault);
  const toast = useStore((s) => s.toast);
  const [busy, setBusy] = useState(false);

  const run = async (call: () => Promise<typeof info>) => {
    setBusy(true);
    try {
      const next = await call();
      if (next) useStore.setState({ vaultInfo: next });
    } catch (e) {
      toast('error', cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!info?.path || info.source === 'none') {
    return (
      <Block title="Vault collegato">
        <p className="vp-empty">Nessun vault collegato: l’agente lavora senza memoria Obsidian.</p>
        <div className="vp-actions">
          <Button variant="primary" onClick={() => void startLink()}>
            Collega vault…
          </Button>
        </div>
        {info?.error && <p className="vp-error">{info.error}</p>}
      </Block>
    );
  }

  const where =
    info.source === 'dedicated'
      ? info.dedicatedFrom === 'impostazioni'
        ? 'Dedicato a questo progetto (impostazioni)'
        : `Dedicato, dichiarato in ${info.dedicatedFrom ?? 'file di progetto'}`
      : 'Vault globale';

  return (
    <>
      <Block title="Vault collegato">
        <div className="vp-linked" title={info.path}>
          <span className="vp-linked-row">
            <strong className="truncate">{basename(info.path)}</strong>
            <span className="tag">{info.source === 'dedicated' ? 'dedicato' : 'globale'}</span>
          </span>
          <span className="vp-path mono truncate">{shortPath(info.path, 4)}</span>
          <span className="vp-sub">
            {where} · {info.writable ? 'scrittura solo in _cuckCoDe/' : 'sola lettura'}
          </span>
        </div>
        {info.error && <p className="vp-error">{info.error}</p>}
        <div className="vp-actions">
          <Button onClick={() => void startLink()}>Cambia vault…</Button>
          {info.source === 'dedicated' && info.dedicatedFrom === 'impostazioni' && (
            <Button disabled={busy} onClick={() => void run(() => api.vault.unlinkProject())}>
              Scollega dal progetto
            </Button>
          )}
          <Button icon={RefreshCw} disabled={busy} onClick={() => void run(() => api.vault.reindex())}>
            Re-indicizza
          </Button>
        </div>
      </Block>
      <dl className="vp-stats" aria-label="Contatori dell’indice">
        <div>
          <dt>Note</dt>
          <dd>{fmt(info.noteCount)}</dd>
        </div>
        <div>
          <dt>Sezioni</dt>
          <dd>{fmt(info.sectionCount)}</dd>
        </div>
        <div>
          <dt>Link</dt>
          <dd>{fmt(info.linkCount)}</dd>
        </div>
        <div>
          <dt>Indicizzazione</dt>
          <dd>{info.indexMs != null ? `${fmt(info.indexMs)} ms` : '—'}</dd>
        </div>
      </dl>
    </>
  );
}

// ------------------------------------------------------------------ settings
function VaultSwitches() {
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.vaultInfo);
  const patch = useStore((s) => s.patchSettings);
  if (!settings) return null;
  return (
    <Block title="Comportamento">
      <div className="vp-switches">
        <Switch checked={settings.vaultAutoSaveLessons} onChange={(v) => void patch({ vaultAutoSaveLessons: v })} title="Salva le lezioni in _cuckCoDe/ senza conferma" testId="vault-autosave">
          Salva le lezioni automaticamente
        </Switch>
        <Switch checked={settings.vaultLosslessCompact} onChange={(v) => void patch({ vaultLosslessCompact: v })} title="La compattazione archivia i turni in _cuckCoDe/Sessions e lascia un indice nel contesto" testId="vault-lossless">
          Compattazione lossless
        </Switch>
        <Switch
          checked={settings.vaultUseContextScript}
          onChange={(v) => void patch({ vaultUseContextScript: v })}
          disabled={info != null && !info.hasContextScript}
          title={info && !info.hasContextScript ? 'vault-context.cjs non trovato nel vault' : 'Esegue vault-context.cjs (timeout 3 s) solo dal tuo vault globale; attivandolo approvi lo script del vault globale corrente. Mai per i vault dichiarati dai progetti.'}
          testId="vault-script"
        >
          Usa vault-context.cjs
        </Switch>
        <Switch
          checked={settings.vaultSemantic}
          onChange={(v) => void patch({ vaultSemantic: v })}
          title="Affianca a BM25 una ricerca per significato con un modello di embedding locale su CPU (si indicizza solo quando l’agente è fermo). Se non è pronta, la ricerca resta BM25."
          testId="vault-semantic"
        >
          Ricerca semantica (embedding locale)
        </Switch>
      </div>
      <p className="vp-semantic" role="status" data-testid="vault-semantic-status">
        {formatSemanticStatus(settings.vaultSemantic ? info?.semantic : null)}
      </p>
    </Block>
  );
}

// ------------------------------------------------------------------ injected notes
function VaultPill({ inj }: { inj: VaultInjection }) {
  const excluded = useStore((s) => s.vaultExcluded.includes(inj.id));
  const togglePinned = useStore((s) => s.togglePinned);
  const toggleExcluded = useStore((s) => s.toggleExcluded);
  const openDialog = useStore((s) => s.openDialog);
  return (
    <div className={cx('vault-pill', `ch-${inj.channel}`, excluded && 'is-excluded')} data-testid="vault-pill" data-channel={inj.channel}>
      <button
        type="button"
        className="pill-main"
        title={`${inj.path}${inj.heading ? ` › ${inj.heading}` : ''}\n${inj.reason}`}
        aria-label={`Anteprima: ${inj.title}`}
        onClick={() => openDialog({ kind: 'notePreview', path: inj.path, heading: inj.heading, title: inj.title })}
      >
        <span className="pill-title truncate">{inj.title}</span>
        <span className="pill-meta">
          <span className="pill-channel">{CHANNEL_LABEL[inj.channel]}</span>
          <span className="pill-tok mono">{fmt(inj.tokens)} tok</span>
          <span className="pill-reason truncate">{excluded ? 'esclusa dal prossimo turno' : inj.reason}</span>
        </span>
      </button>
      <span className="pill-actions">
        <OpenInObsidian path={inj.path} variant="icon" className="mini" />
        <IconButton
          icon={inj.pinned ? PinOff : Pin}
          label={inj.pinned ? `Rimuovi il pin da “${inj.title}”` : `Fissa “${inj.title}” (sempre iniettata)`}
          aria-pressed={inj.pinned}
          active={inj.pinned}
          className="mini"
          onClick={() => void togglePinned(inj.id)}
        />
        <IconButton
          icon={excluded ? Eye : EyeOff}
          label={excluded ? `Includi di nuovo “${inj.title}”` : `Escludi “${inj.title}”`}
          aria-pressed={excluded}
          active={excluded}
          className="mini"
          onClick={() => void toggleExcluded(inj.id)}
        />
      </span>
    </div>
  );
}

function InjectedNotes() {
  const turn = useStore((s) => s.vaultTurn);
  const budgetSetting = useStore((s) => s.settings?.vaultBudgetTokens);
  const budget = turn?.budget ?? budgetSetting ?? 2400;
  const total = turn?.totalTokens ?? 0;
  const pct = Math.min(100, (total / Math.max(1, budget)) * 100);
  const byChannel = (c: VaultChannel) => turn?.injections.filter((i) => i.channel === c).reduce((n, i) => n + i.tokens, 0) ?? 0;

  return (
    <Block title="Note iniettate in questo turno" testId="vault-injected">
      <div className="vp-budget">
        <div className="vp-budget-row">
          <span className="vp-sub">Budget per turno</span>
          <span className="mono vp-budget-val">
            {fmt(total)} / {fmt(budget)} token
          </span>
        </div>
        <div
          className={cx('vp-meter', pct > 95 && 'is-full')}
          role="meter"
          aria-label="Token iniettati rispetto al budget"
          aria-valuemin={0}
          aria-valuemax={budget}
          aria-valuenow={total}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
        {turn && turn.injections.length > 0 && (
          <span className="vp-sub">
            Qualità {fmt(byChannel('quality'))} · Errori {fmt(byChannel('errors'))} · Spec {fmt(byChannel('spec'))}
            {turn.areas.length > 0 && ` · aree ${turn.areas.join(', ')}`}
          </span>
        )}
      </div>
      {!turn || turn.injections.length === 0 ? (
        <p className="vp-empty">Nessuna nota iniettata: compaiono qui al prossimo messaggio all’agente.</p>
      ) : (
        <ul className="vp-pills" aria-label="Note iniettate">
          {turn.injections.map((inj) => (
            <li key={inj.id}>
              <VaultPill inj={inj} />
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

// ------------------------------------------------------------------ lessons
function LessonCard({ lesson }: { lesson: LessonDraft }) {
  const save = useStore((s) => s.saveLesson);
  const discard = useStore((s) => s.discardLesson);
  const [busy, setBusy] = useState(false);
  return (
    <div className="lesson-card" data-testid="lesson-card">
      <div className="lesson-meta">
        <span className="lesson-cat">{lesson.category}</span>
        <span className="lesson-src">{SOURCE_LABEL[lesson.source]}</span>
        {lesson.links.length > 0 && <span className="lesson-src">{lesson.links.length} collegamenti</span>}
      </div>
      <p className="lesson-title">{lesson.title}</p>
      {lesson.savedPath ? (
        <p className="lesson-saved" title={lesson.savedPath}>
          <Ic icon={Check} size={14} className="tone-green" />
          <span className="mono truncate">{lesson.savedPath}</span>
          <OpenInObsidian path={lesson.savedPath} variant="icon" className="mini" />
        </p>
      ) : (
        <div className="lesson-actions">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void save(lesson.id).finally(() => setBusy(false));
            }}
          >
            Salva
          </Button>
          <Button disabled={busy} onClick={() => void discard(lesson.id)}>
            Scarta
          </Button>
        </div>
      )}
    </div>
  );
}

function Lessons() {
  const lessons = useStore((s) => s.lessons);
  return (
    <Block title="Lezioni apprese" testId="vault-lessons" actions={lessons.length > 0 ? <span className="side-count">{lessons.length}</span> : undefined}>
      {lessons.length === 0 ? (
        <p className="vp-empty">Le bozze nascono da errori risolti e goal completati; vengono scritte solo in _cuckCoDe/.</p>
      ) : (
        <ul className="vp-lessons">
          {lessons.map((l) => (
            <li key={l.id}>
              <LessonCard lesson={l} />
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

// ------------------------------------------------------------------ search
function VaultSearch() {
  const info = useStore((s) => s.vaultInfo);
  const openDialog = useStore((s) => s.openDialog);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<VaultSearchHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = q.trim();

  useEffect(() => {
    if (!query) {
      setHits(null);
      setError(null);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      Promise.resolve()
        .then(() => api.vault.search(query))
        .then((r) => {
          if (!alive) return;
          setHits(r);
          setError(null);
        })
        .catch((e: unknown) => alive && setError(cleanError(e)));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query]);

  return (
    <Block title="Cerca nel vault" testId="vault-search">
      <label className="vp-search">
        <Ic icon={Search} size={14} />
        <input
          className="vp-search-input"
          type="search"
          value={q}
          disabled={!info?.path}
          placeholder="Cerca note e sezioni…"
          aria-label="Cerca nel vault"
          onChange={(e) => setQ(e.target.value)}
        />
      </label>
      {error && <p className="vp-error">{error}</p>}
      {hits && hits.length === 0 && <p className="vp-empty">Nessun risultato per “{query}”.</p>}
      {hits && hits.length > 0 && (
        <ul className="vp-hits" aria-label="Risultati">
          {hits.map((h) => (
            <li key={`${h.path}#${h.heading ?? ''}`}>
              <button
                type="button"
                className="vp-hit"
                title={h.path}
                onClick={() => openDialog({ kind: 'notePreview', path: h.path, heading: h.heading, title: h.title })}
              >
                <span className="vp-hit-head">
                  <span className="vp-hit-title truncate">
                    {h.title}
                    {h.heading ? ` › ${h.heading}` : ''}
                  </span>
                  <span className="vp-hit-area">{h.area}</span>
                </span>
                <span className="vp-hit-snippet">{h.snippet}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

export function VaultPanel() {
  return (
    <div className="vault-panel" data-testid="vault-panel">
      <LinkedVault />
      <InjectedNotes />
      <Lessons />
      <VaultSearch />
      <VaultSwitches />
    </div>
  );
}
