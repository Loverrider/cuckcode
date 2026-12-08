import { ChevronRight, File, Folder, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FsEntry } from '../../../shared/types';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';

/** Never shown, whatever the backend returns. */
const HIDDEN = new Set(['.git', 'node_modules']);
const visible = (list: FsEntry[]) => list.filter((e) => !HIDDEN.has(e.name));

/** Lazy project file tree (left column of the Editor tab). Click on a file opens it in the editor. */
export function FileTree() {
  const workspace = useStore((s) => s.workspace);
  const root = workspace?.root ?? null;
  const activeFile = useStore((s) => s.activeFile);
  const openFile = useStore((s) => s.openFile);
  const toast = useStore((s) => s.toast);
  const [entries, setEntries] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const load = useCallback(
    async (dir: string) => {
      try {
        const list = await api.workspace.listDir(dir);
        setEntries((prev) => ({ ...prev, [dir]: visible(list) }));
      } catch (e) {
        toast('error', cleanError(e));
      }
    },
    [toast],
  );

  const reload = useCallback(() => {
    void load('');
    expandedRef.current.forEach((d) => void load(d));
  }, [load]);

  // New root: start from scratch.
  useEffect(() => {
    setEntries({});
    setExpanded(new Set());
  }, [root]);
  // Any workspace change (agent edits, git, root switch) refreshes the root and the open folders.
  useEffect(() => {
    if (root) reload();
  }, [workspace, root, reload]);

  const toggle = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else {
        next.add(dir);
        if (!entries[dir]) void load(dir);
      }
      return next;
    });
  };

  const level = (dir: string, depth: number) => (
    <ul role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? 'File del progetto' : undefined} className="tree-list">
      {(entries[dir] ?? []).map((e) => {
        const isDir = e.type === 'dir';
        const open = expanded.has(e.path);
        const current = !isDir && e.path === activeFile;
        return (
          <li key={e.path} role="none">
            <button
              type="button"
              role="treeitem"
              aria-expanded={isDir ? open : undefined}
              aria-selected={current}
              className={cx('tree-row', current && 'is-active')}
              style={{ paddingLeft: 4 + depth * 12 }}
              title={e.path}
              onClick={() => (isDir ? toggle(e.path) : openFile(e.path))}
            >
              {isDir ? <Ic icon={ChevronRight} size={12} className={cx('chev', open && 'is-open')} /> : <span className="tree-gap" />}
              <Ic icon={isDir ? Folder : File} size={14} className="tree-icon" />
              <span className="truncate">{e.name}</span>
            </button>
            {isDir && open && level(e.path, depth + 1)}
          </li>
        );
      })}
    </ul>
  );

  return (
    <section className="ftree" aria-label="File del progetto">
      <header className="ftree-head">
        <h3>File</h3>
        <IconButton icon={RefreshCw} label="Aggiorna albero file" className="mini" onClick={reload} />
      </header>
      <div className="file-tree" data-testid="file-tree">
        {entries[''] ? level('', 0) : <p className="ftree-empty">{root ? 'Caricamento…' : 'Nessuna cartella aperta.'}</p>}
      </div>
    </section>
  );
}
