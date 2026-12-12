import { RotateCw } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { BeastGroup, BeastResult, BeastScan, DroppedNoteInfo, ThinkSetting, VaultNoteContent } from '../../shared/types';
import { api } from '../lib/api';
import { cleanError } from '../lib/errors';
import { basename, bytesToGb, shortPath } from '../lib/format';
import { renderMarkdown } from '../lib/markdown';
import { useStore } from '../lib/store';
import { Button } from './ui/Button';
import { OpenInObsidian } from './ui/OpenInObsidian';
import { SegmentedControl } from './ui/SegmentedControl';
import { Sheet } from './ui/Sheet';
import { Switch } from './ui/Switch';

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function NewWorktreeSheet({ onClose }: { onClose: () => void }) {
  const toast = useStore((s) => s.toast);
  const refresh = useStore((s) => s.refreshWorktrees);
  const [name, setName] = useState('');
  const [base, setBase] = useState('HEAD');
  const [branches, setBranches] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const slug = slugify(name);

  useEffect(() => {
    api.git.branches().then(setBranches).catch(() => setBranches([]));
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!slug) return;
    setBusy(true);
    try {
      const wt = await api.git.createWorktree({ name: slug, baseRef: base });
      toast('success', `Worktree “${wt.branch ?? slug}” creato e attivo.`);
      await refresh();
      onClose();
    } catch (err) {
      toast('error', cleanError(err));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Nuovo worktree"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" type="submit" form="new-worktree-form" disabled={!slug || busy}>
            Crea worktree
          </Button>
        </>
      }
    >
      <form id="new-worktree-form" className="form" onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span className="field-label">Nome</span>
          <input className="input" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="es. fix-login" maxLength={60} />
          <span className="field-hint">{slug ? `Branch: cuck/${slug}` : 'Lettere minuscole, numeri e trattini.'}</span>
        </label>
        <label className="field">
          <span className="field-label">Parti da</span>
          <select className="input" value={base} onChange={(e) => setBase(e.target.value)}>
            <option value="HEAD">HEAD (commit corrente)</option>
            {branches.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </label>
      </form>
    </Sheet>
  );
}

function MergeSheet({ path, branch, onClose }: { path: string; branch: string | null; onClose: () => void }) {
  const toast = useStore((s) => s.toast);
  const refreshWt = useStore((s) => s.refreshWorktrees);
  const refreshGit = useStore((s) => s.refreshGit);
  const [message, setMessage] = useState('');
  const [removeAfter, setRemoveAfter] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.git.mergeWorktree(path, { commitMessage: message.trim() || undefined, removeAfter });
      if (res.ok) toast('success', res.message || `Merge di ${res.mergedBranch} in ${res.into} completato.`);
      else toast('error', `Conflitti nel merge: ${res.conflicts.join(', ') || res.message}`);
      await Promise.all([refreshWt(), refreshGit()]);
      onClose();
    } catch (err) {
      toast('error', cleanError(err));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={`Merge di ${branch ?? 'worktree'} nella main`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" type="submit" form="merge-form" disabled={busy}>
            Esegui merge
          </Button>
        </>
      }
    >
      <form id="merge-form" className="form" onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span className="field-label">Messaggio di commit (per le modifiche non committate)</span>
          <input className="input" data-autofocus value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Opzionale" />
        </label>
        <label className="check-row">
          <input type="checkbox" checked={removeAfter} onChange={(e) => setRemoveAfter(e.target.checked)} />
          <span>Rimuovi worktree e branch dopo il merge</span>
        </label>
      </form>
    </Sheet>
  );
}

function LinkVaultSheet({ path, onClose }: { path: string; onClose: () => void }) {
  const toast = useStore((s) => s.toast);
  const info = useStore((s) => s.vaultInfo);
  const projectName = useStore((s) => s.workspace?.name);
  const [scope, setScope] = useState<'global' | 'project'>(info?.source === 'global' ? 'project' : 'global');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const next = await api.vault.link(path, scope);
      useStore.setState({ vaultInfo: next });
      toast('success', scope === 'global' ? `Vault globale: ${basename(path)}.` : `Vault dedicato a ${projectName ?? 'questo progetto'}: ${basename(path)}.`);
      onClose();
    } catch (err) {
      toast('error', cleanError(err));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Collega vault"
      onClose={onClose}
      testId="link-vault-sheet"
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" type="submit" form="link-vault-form" disabled={busy}>
            Collega
          </Button>
        </>
      }
    >
      <form id="link-vault-form" className="form" onSubmit={(e) => void submit(e)}>
        <p className="sheet-text mono" title={path}>
          {shortPath(path, 4)}
        </p>
        <fieldset className="choice-group">
          <legend className="field-label">Dove usarlo</legend>
          <label className="choice-row">
            <input type="radio" name="vault-scope" data-autofocus checked={scope === 'global'} onChange={() => setScope('global')} />
            <span>
              <span className="choice-title">Globale</span>
              <span className="field-hint">Valido per tutti i progetti senza un vault dedicato.</span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="vault-scope" checked={scope === 'project'} onChange={() => setScope('project')} />
            <span>
              <span className="choice-title">Solo questo progetto</span>
              <span className="field-hint">Vault dedicato: ha la precedenza esclusiva su quello globale.</span>
            </span>
          </label>
        </fieldset>
      </form>
    </Sheet>
  );
}

function NotePreviewSheet({ path, heading, title, onClose }: { path: string; heading?: string | null; title?: string; onClose: () => void }) {
  const [note, setNote] = useState<VaultNoteContent | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.vault
      .readNote(path, heading ?? undefined)
      .then((n) => alive && setNote(n))
      .catch((e: unknown) => alive && setError(cleanError(e)));
    return () => {
      alive = false;
    };
  }, [path, heading]);

  // Frontmatter is metadata, not reading material.
  const html = note ? renderMarkdown(note.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')) : '';

  return (
    <Sheet title={note?.title ?? title ?? basename(path)} onClose={onClose} width={640} testId="note-preview-sheet"
      footer={
        <>
          <OpenInObsidian path={path} />
          <Button onClick={onClose}>Chiudi</Button>
        </>
      }
    >
      <p className="note-path mono truncate" title={path}>
        {path}
        {heading ? ` › ${heading}` : ''}
      </p>
      {error ? <p className="sys-error">{error}</p> : !note ? <p className="side-empty">Caricamento…</p> : <div className="md note-md selectable" dangerouslySetInnerHTML={{ __html: html }} />}
      {note?.truncated && <p className="field-hint">Anteprima troncata.</p>}
    </Sheet>
  );
}

function GoalDropSheet({ info, onClose }: { info: DroppedNoteInfo; onClose: () => void }) {
  const toast = useStore((s) => s.toast);
  const [tick, setTick] = useState(!info.insideVault);
  const [busy, setBusy] = useState(false);

  const start = async () => {
    setBusy(true);
    try {
      await api.vault.goalFromNote(info.filePath, { tickInNote: tick });
      onClose();
    } catch (err) {
      toast('error', cleanError(err));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="Avvia /goal da nota"
      onClose={onClose}
      testId="goal-drop-sheet"
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" data-autofocus disabled={busy} onClick={() => void start()}>
            Avvia /goal
          </Button>
        </>
      }
    >
      <div className="drop-info">
        <p className="drop-title" title={info.filePath}>
          {info.title}
        </p>
        <p className="side-sub mono truncate" title={info.filePath}>
          {shortPath(info.filePath, 3)}
        </p>
        <dl className="drop-facts">
          <div>
            <dt>Tipo</dt>
            <dd>{info.kind === 'canvas' ? 'Canvas' : 'Nota Markdown'}</dd>
          </div>
          <div>
            <dt>Checkbox</dt>
            <dd>{info.checklistItems}</dd>
          </div>
          <div>
            <dt>Note collegate</dt>
            <dd>{info.linkedNotes}</dd>
          </div>
        </dl>
      </div>
      <Switch checked={tick} onChange={setTick} testId="goal-tick-switch">
        Spunta le checkbox nella nota
      </Switch>
      <p className="field-hint">Le note manuali del vault non vengono mai modificate, a meno che tu non attivi questa opzione.</p>
    </Sheet>
  );
}

const THINK_OPTIONS: Array<{ value: ThinkSetting; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

function SettingsSheet({ onClose }: { onClose: () => void }) {
  const settings = useStore((s) => s.settings);
  const patch = useStore((s) => s.patchSettings);
  const [serverUrl, setServerUrl] = useState(settings?.serverUrl ?? '');
  const [qwenRoot, setQwenRoot] = useState(settings?.qwenRoot ?? '');
  if (!settings) return null;

  const num = (key: 'goalMaxCycles' | 'commandTimeoutSec', min: number, max: number) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) void patch({ [key]: Math.max(min, Math.min(max, Math.round(v))) });
  };

  return (
    <Sheet title="Impostazioni" onClose={onClose} width={460} footer={<Button variant="primary" onClick={onClose}>Fine</Button>}>
      <div className="form">
        <div className="field">
          <span className="field-label">Thinking predefinito</span>
          <SegmentedControl
            ariaLabel="Thinking predefinito"
            options={THINK_OPTIONS}
            value={settings.thinkDefault}
            onChange={(v) => void patch({ thinkDefault: v })}
          />
        </div>
        <label className="field">
          <span className="field-label">URL del server (solo loopback)</span>
          <input
            className="input input-mono"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            onBlur={() => serverUrl !== settings.serverUrl && void patch({ serverUrl })}
          />
        </label>
        <label className="field">
          <span className="field-label">Cartella QWEN4 (vuoto = rilevamento automatico)</span>
          <input
            className="input input-mono"
            value={qwenRoot}
            onChange={(e) => setQwenRoot(e.target.value)}
            onBlur={() => qwenRoot !== settings.qwenRoot && void patch({ qwenRoot })}
          />
        </label>
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Cicli /goal (0 = illimitati)</span>
            <input className="input" type="number" min={0} defaultValue={settings.goalMaxCycles} onBlur={num('goalMaxCycles', 0, Number.MAX_SAFE_INTEGER)} />
          </label>
          <label className="field">
            <span className="field-label">Timeout comandi (s)</span>
            <input className="input" type="number" min={5} max={900} defaultValue={settings.commandTimeoutSec} onBlur={num('commandTimeoutSec', 5, 900)} />
          </label>
        </div>
        <label className="check-row">
          <input type="checkbox" checked={settings.goalAutoApprove} onChange={(e) => void patch({ goalAutoApprove: e.target.checked })} />
          <span>Auto-approva i tool in modalità Goal</span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={settings.goalUseWorktree} onChange={(e) => void patch({ goalUseWorktree: e.target.checked })} />
          <span>Esegui /goal in un worktree dedicato</span>
        </label>
        <label className="check-row">
          <input type="checkbox" checked={settings.goalFreshEyesAudit} onChange={(e) => void patch({ goalFreshEyesAudit: e.target.checked })} />
          <span>Fresh-Eyes Audit: revisore isolato in sola lettura prima di chiudere /goal</span>
        </label>
      </div>
    </Sheet>
  );
}

type BeastPhase =
  | { name: 'scanning' }
  | { name: 'list'; scan: BeastScan }
  | { name: 'killing'; scan: BeastScan }
  | { name: 'done'; scan: BeastScan; result: BeastResult }
  | { name: 'error'; message: string };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function BeastRow({ g, checked, disabled, onToggle }: { g: BeastGroup; checked: boolean; disabled: boolean; onToggle: () => void }) {
  // A window title equal to the app name adds nothing: show it only when it says more (e.g. the open document).
  const title = g.windowTitle && g.windowTitle.trim().toLowerCase() !== g.name.trim().toLowerCase() ? g.windowTitle : undefined;
  const sub = g.reason ?? title;
  return (
    <li>
      <label className="beast-row" title={g.exePath}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={onToggle} />
        <span className="beast-body">
          <span className="beast-line">
            <span className="beast-name truncate">{g.name}</span>
            <span className="beast-meta mono">
              {plural(g.processCount, 'processo', 'processi')} · {bytesToGb(g.ramBytes)} GB
            </span>
          </span>
          {sub && <span className="beast-sub truncate">{sub}</span>}
        </span>
      </label>
    </li>
  );
}

function BeastSheet({ onClose }: { onClose: () => void }) {
  const serverState = useStore((s) => s.server.state);
  const agentRunning = useStore((s) => s.agent.running);
  const serverAction = useStore((s) => s.serverAction);
  const [phase, setPhase] = useState<BeastPhase>({ name: 'scanning' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const aliveRef = useRef(true);
  const scanningRef = useRef(true);
  scanningRef.current = phase.name === 'scanning';

  const scan = () => {
    setPhase({ name: 'scanning' });
    api.beast
      .scan()
      .then((s) => {
        if (!aliveRef.current) return;
        setSelected(new Set(s.groups.filter((g) => g.verdict === 'close').map((g) => g.key)));
        setPhase({ name: 'list', scan: s });
      })
      .catch((e: unknown) => aliveRef.current && setPhase({ name: 'error', message: cleanError(e) }));
  };

  useEffect(() => {
    aliveRef.current = true;
    scan();
    return () => {
      aliveRef.current = false;
      if (scanningRef.current) void api.beast.cancel().catch(() => undefined); // closing the sheet aborts the AI request
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const killing = phase.name === 'killing';
  const toggle = (key: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const confirm = async (s: BeastScan) => {
    setPhase({ name: 'killing', scan: s });
    try {
      const result = await api.beast.kill(s.scanId, [...selected]);
      if (aliveRef.current) setPhase({ name: 'done', scan: s, result });
    } catch (e) {
      if (aliveRef.current) setPhase({ name: 'error', message: cleanError(e) });
    }
  };

  const restart = () => {
    void serverAction('restart');
    onClose();
  };

  let body: ReactNode;
  let footer: ReactNode;
  if (phase.name === 'scanning') {
    body = (
      <p className="sheet-text" role="status">
        Analizzo i processi… l’AI locale sceglie cosa chiudere
      </p>
    );
    footer = <Button onClick={onClose}>Annulla</Button>;
  } else if (phase.name === 'error') {
    body = <p className="sys-error">{phase.message}</p>;
    footer = (
      <>
        <Button onClick={onClose}>Chiudi</Button>
        <Button variant="primary" onClick={scan}>
          Riprova
        </Button>
      </>
    );
  } else if (phase.name === 'done') {
    const { result } = phase;
    const canRestart = !agentRunning && serverState === 'online';
    body = (
      <>
        <p className="sheet-text" role="status">
          Chiuse {plural(result.closedApps, 'app', 'app')} ({plural(result.closedProcesses, 'processo', 'processi')}) · liberati ~{bytesToGb(result.freedEstimateBytes)} GB · RAM libera ora:{' '}
          {bytesToGb(result.freeRamBytes)} GB
        </p>
        {result.failed.length > 0 && (
          <ul className="beast-fail">
            {result.failed.map((f) => (
              <li key={f.name}>
                {f.name}: {f.reason}
              </li>
            ))}
          </ul>
        )}
        <p className="field-hint">llama-server decide all’avvio quanta parte del modello mettere in VRAM: riavvialo per usare la VRAM liberata.</p>
      </>
    );
    footer = (
      <>
        <Button icon={RotateCw} disabled={!canRestart} onClick={restart}>
          Riavvia server
        </Button>
        <Button variant="primary" onClick={onClose} data-autofocus>
          Fine
        </Button>
      </>
    );
  } else {
    const { scan: s } = phase;
    const toClose = s.groups.filter((g) => g.verdict === 'close');
    const kept = s.groups.filter((g) => g.verdict === 'keep');
    const chosen = s.groups.filter((g) => selected.has(g.key));
    const chosenBytes = chosen.reduce((sum, g) => sum + g.ramBytes, 0);
    const section = (title: string, list: BeastGroup[]) =>
      list.length > 0 && (
        <section className="beast-section">
          <h3 className="beast-section-title">{title}</h3>
          <ul className="beast-list">
            {list.map((g) => (
              <BeastRow key={g.key} g={g} checked={selected.has(g.key)} disabled={killing} onToggle={() => toggle(g.key)} />
            ))}
          </ul>
        </section>
      );
    body = (
      <>
        <p className="sheet-text">
          RAM libera: {bytesToGb(s.freeRamBytes)} GB su {bytesToGb(s.totalRamBytes)} GB · Selezione: {s.source === 'ai' ? 'AI locale' : 'regole'}
          {s.note ? ` · ${s.note}` : ''}
        </p>
        <p className="field-hint">{s.protectedCount} processi protetti (Windows, cuckCoDe, llama-server) non compaiono qui.</p>
        <p className="beast-warn">Le app chiuse perdono il lavoro non salvato.</p>
        {section(`Da chiudere (${toClose.length})`, toClose)}
        {section(`Tenute (${kept.length})`, kept)}
        {s.groups.length === 0 && <p className="side-empty">Nessuna app da chiudere.</p>}
      </>
    );
    footer = (
      <>
        <Button disabled={killing} onClick={onClose}>
          Annulla
        </Button>
        <Button variant="danger" disabled={killing || chosen.length === 0} onClick={() => void confirm(s)}>
          Chiudi {plural(chosen.length, 'app', 'app')} (~{bytesToGb(chosenBytes)} GB)
        </Button>
      </>
    );
  }

  return (
    <Sheet title="Beast mode" onClose={killing ? () => undefined : onClose} width={560} testId="beast-sheet" footer={footer}>
      {body}
    </Sheet>
  );
}

export function DialogHost() {
  const dialog = useStore((s) => s.dialog);
  const openDialog = useStore((s) => s.openDialog);
  if (!dialog) return null;
  const close = () => openDialog(null);
  if (dialog.kind === 'settings') return <SettingsSheet onClose={close} />;
  if (dialog.kind === 'newWorktree') return <NewWorktreeSheet onClose={close} />;
  if (dialog.kind === 'linkVault') return <LinkVaultSheet path={dialog.path} onClose={close} />;
  if (dialog.kind === 'notePreview') return <NotePreviewSheet path={dialog.path} heading={dialog.heading} title={dialog.title} onClose={close} />;
  if (dialog.kind === 'goalDrop') return <GoalDropSheet info={dialog.info} onClose={close} />;
  if (dialog.kind === 'beast') return <BeastSheet onClose={close} />;
  return <MergeSheet path={dialog.path} branch={dialog.branch} onClose={close} />;
}
