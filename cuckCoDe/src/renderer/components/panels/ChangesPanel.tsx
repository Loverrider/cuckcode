import { Check, FileCode2, GitCommitHorizontal, GitMerge, Minus, Plus, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { FileDiff, GitChangeKind, GitFileChange } from '../../../shared/types';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { basename, dirname } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { DiffView } from './DiffView';

const KIND_LETTER: Record<GitChangeKind, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflicted: '!' };
const KIND_LABEL: Record<GitChangeKind, string> = {
  modified: 'Modificato',
  added: 'Aggiunto',
  deleted: 'Eliminato',
  renamed: 'Rinominato',
  untracked: 'Non tracciato',
  conflicted: 'In conflitto',
};

function ChangeRow({ file, selected }: { file: GitFileChange; selected: boolean }) {
  const select = useStore((s) => s.selectChange);
  const openFile = useStore((s) => s.openFile);
  const refresh = useStore((s) => s.refreshGit);
  const askConfirm = useStore((s) => s.askConfirm);
  const toast = useStore((s) => s.toast);
  const dir = dirname(file.path);

  const run = async (fn: () => Promise<void>) => {
    try {
      await fn();
      await refresh();
    } catch (e) {
      toast('error', cleanError(e));
    }
  };

  return (
    <li className={cx('change-item', selected && 'is-selected')}>
      <button type="button" className="change-row" data-testid="change-row" aria-current={selected} title={`${file.path} · ${KIND_LABEL[file.kind]}`} onClick={() => select(file.path)}>
        <span className={cx('badge', `badge-${file.kind}`)} aria-label={KIND_LABEL[file.kind]}>
          {KIND_LETTER[file.kind]}
        </span>
        <span className="change-name truncate">
          <strong>{basename(file.path)}</strong>
          {dir && <span className="change-dir"> {dir}</span>}
        </span>
        <span className="change-stats mono">
          {file.added > 0 && <span className="stat-add">+{file.added}</span>}
          {file.deleted > 0 && <span className="stat-del">−{file.deleted}</span>}
        </span>
        <span className="change-staged">{file.staged && <Ic icon={Check} size={14} className="staged-tick" />}</span>
        {file.staged && <span className="sr-only">in stage</span>}
      </button>
      <span className="row-actions">
        {file.staged ? (
          <IconButton icon={Minus} label="Rimuovi dallo stage" className="mini" onClick={() => void run(() => api.git.unstage([file.path]))} />
        ) : (
          <IconButton icon={Plus} label="Accetta (stage)" className="mini" onClick={() => void run(() => api.git.stage([file.path]))} />
        )}
        {file.kind !== 'deleted' && <IconButton icon={FileCode2} label="Apri nell’editor" className="mini" onClick={() => openFile(file.path)} />}
        <IconButton
          icon={Undo2}
          label="Scarta modifiche"
          tone="danger"
          className="mini"
          onClick={() =>
            askConfirm({
              title: `Scartare le modifiche a ${basename(file.path)}?`,
              message: file.kind === 'untracked' ? 'Il file non tracciato verrà eliminato. L’operazione non è reversibile.' : 'Le modifiche non committate verranno perse. L’operazione non è reversibile.',
              confirmLabel: 'Scarta',
              destructive: true,
              onConfirm: () => run(() => api.git.discard([file.path])),
            })
          }
        />
      </span>
    </li>
  );
}

function CommitForm({ stagedCount, onDone }: { stagedCount: number; onDone: () => void }) {
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useStore((s) => s.toast);
  const refresh = useStore((s) => s.refreshGit);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!msg.trim()) return;
    setBusy(true);
    try {
      const res = await api.git.commit(msg.trim(), { all: stagedCount === 0 });
      toast('success', `Commit ${res.hash.slice(0, 7)} creato.`);
      await refresh();
      onDone();
    } catch (err) {
      toast('error', cleanError(err));
      setBusy(false);
    }
  };
  return (
    <form className="commit-form" onSubmit={(e) => void submit(e)}>
      <input className="input" data-autofocus autoFocus value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Messaggio di commit" aria-label="Messaggio di commit" />
      <Button variant="primary" type="submit" disabled={!msg.trim() || busy}>
        Commit
      </Button>
      <span className="field-hint commit-hint">{stagedCount > 0 ? `${stagedCount} file in stage verranno committati.` : 'Nessun file in stage: verranno committati tutti.'}</span>
    </form>
  );
}

export function ChangesPanel({ active }: { active: boolean }) {
  const git = useStore((s) => s.git);
  const workspace = useStore((s) => s.workspace);
  const worktrees = useStore((s) => s.worktrees);
  const selected = useStore((s) => s.selectedChange);
  const diffView = useStore((s) => s.diffView);
  const setDiffView = useStore((s) => s.setDiffView);
  const refresh = useStore((s) => s.refreshGit);
  const askConfirm = useStore((s) => s.askConfirm);
  const openDialog = useStore((s) => s.openDialog);
  const [commitOpen, setCommitOpen] = useState(false);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const reqId = useRef(0);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const t = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(t);
  }, [active, refresh]);

  const file = git?.files.find((f) => f.path === selected) ?? null;
  const fileKey = file ? `${file.path}|${file.added}|${file.deleted}|${file.kind}|${file.staged}` : null;
  useEffect(() => {
    if (!fileKey || !file) {
      setDiff(null);
      setDiffError(null);
      return;
    }
    const id = ++reqId.current;
    api.git
      .diff(file.path)
      .then((d) => {
        if (id !== reqId.current) return;
        setDiff(d);
        setDiffError(null);
      })
      .catch((e: unknown) => {
        if (id !== reqId.current) return;
        setDiff(null);
        setDiffError(cleanError(e));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileKey]);

  if (git && !git.isGit) return <div className="empty-note changes-empty">Questa cartella non è un repository Git: le modifiche non sono tracciate.</div>;
  const files = git?.files ?? [];
  const stagedCount = files.filter((f) => f.staged).length;
  const mainBranch = worktrees.find((w) => w.isMain)?.branch ?? 'main';

  return (
    <div className="changes">
      <div className="changes-head">
        <p className="changes-summary" aria-live="polite">
          <strong>{files.length} file</strong>
          <span className="stat-add mono"> +{git?.totalAdded ?? 0}</span>
          <span className="stat-del mono"> −{git?.totalDeleted ?? 0}</span>
        </p>
        <div className="changes-actions">
          <Button icon={GitCommitHorizontal} disabled={files.length === 0} onClick={() => setCommitOpen((v) => !v)}>
            Commit…
          </Button>
          {workspace?.isWorktree && (
            <Button icon={GitMerge} onClick={() => openDialog({ kind: 'merge', path: workspace.root, branch: workspace.branch })}>
              Merge in {mainBranch}
            </Button>
          )}
          <Button
            variant="danger"
            disabled={files.length === 0}
            onClick={() =>
              askConfirm({
                title: 'Scartare tutte le modifiche?',
                message: 'Verranno annullate tutte le modifiche non committate e cancellati i file non tracciati (git reset --hard + clean). L’operazione non è reversibile.',
                confirmLabel: 'Scarta tutto',
                destructive: true,
                onConfirm: async () => {
                  await api.git.discardAll();
                  await refresh();
                },
              })
            }
          >
            Scarta tutto
          </Button>
        </div>
      </div>
      {commitOpen && <CommitForm stagedCount={stagedCount} onDone={() => setCommitOpen(false)} />}
      {files.length === 0 ? (
        <div className="empty-note changes-empty">Nessuna modifica. L’albero di lavoro è pulito.</div>
      ) : (
        <ul className="change-list" aria-label="File modificati">
          {files.map((f) => (
            <ChangeRow key={f.path} file={f} selected={f.path === selected} />
          ))}
        </ul>
      )}
      <div className="diff-pane">
        {file && (
          <div className="diff-head">
            <span className="diff-path mono truncate" title={file.path}>
              {file.path}
            </span>
            <SegmentedControl
              size="sm"
              ariaLabel="Modalità diff"
              value={diffView}
              onChange={setDiffView}
              options={[
                { value: 'inline', label: 'Inline', testId: 'diff-toggle-inline' },
                { value: 'split', label: 'Affiancato', testId: 'diff-toggle-split' },
              ]}
            />
          </div>
        )}
        {!file && files.length > 0 && <div className="empty-note">Seleziona un file per vedere le differenze.</div>}
        {file && diffError && <div className="empty-note tone-red">{diffError}</div>}
        {file && diff && !diffError && <DiffView diff={diff} mode={diffView} />}
      </div>
    </div>
  );
}
