import { Check, ChevronDown, GitBranch, GitMerge, PanelBottom, PanelLeft, PanelRight, Play, Plus, RotateCw, ScrollText, Square, Trash2, Zap } from 'lucide-react';
import type { ServerState, Worktree } from '../../shared/types';
import { api } from '../lib/api';
import { cleanError } from '../lib/errors';
import { basename, mibToGb, samePath, shortPath } from '../lib/format';
import { activeProjectRoot, useStore } from '../lib/store';
import { cx } from '../lib/cx';
import { Button } from './ui/Button';
import { Ic } from './ui/Ic';
import { IconButton } from './ui/IconButton';
import { Popover } from './ui/Popover';

const STATE_LABEL: Record<ServerState, string> = {
  online: 'Online',
  loading: 'Caricamento…',
  starting: 'Avvio…',
  stopping: 'Arresto…',
  offline: 'Offline',
  error: 'Errore',
};

const STATE_TONE: Record<ServerState, 'green' | 'amber' | 'grey' | 'red'> = {
  online: 'green',
  loading: 'amber',
  starting: 'amber',
  stopping: 'amber',
  offline: 'grey',
  error: 'red',
};

// ------------------------------------------------------------------ server pill + popover
function ServerPill() {
  const server = useStore((s) => s.server);
  const busy = useStore((s) => s.serverBusy);
  const act = useStore((s) => s.serverAction);
  const gpu = useStore((s) => s.gpu);
  const tps = useStore((s) => s.agent.tokPerSec);
  const showDrawerTab = useStore((s) => s.showDrawerTab);
  const tone = STATE_TONE[server.state];
  const canStart = server.state === 'offline' || server.state === 'error';
  const canStop = server.state === 'online' || server.state === 'loading' || server.state === 'starting';
  const vramPct = gpu ? Math.min(100, (gpu.memUsedMiB / gpu.memTotalMiB) * 100) : 0;
  const vramTone = vramPct > 95 ? 'red' : vramPct > 85 ? 'amber' : 'accent';

  return (
    <Popover
      placement="bottom-end"
      panelRole="dialog"
      panelLabel="Stato del server"
      panelTestId="server-popover"
      panelClassName="server-pop"
      trigger={({ toggle, open, ...aria }) => (
        <button type="button" className={cx('server-pill', open && 'is-open')} data-testid="server-status" onClick={toggle} {...aria}>
          <span className={cx('dot', `dot-${tone}`)} aria-hidden="true" />
          <span className={cx('server-label', `tone-${tone}`)} role="status">
            {STATE_LABEL[server.state]}
          </span>
          <Ic icon={ChevronDown} size={12} />
        </button>
      )}
    >
      {(close) => (
        <div className="srv">
          <dl className="srv-grid">
            <dt>Modello</dt>
            <dd className="mono truncate" title={server.model ?? undefined}>
              {server.model ?? '—'}
            </dd>
            <dt>Contesto</dt>
            <dd className="mono">{server.nCtx ? `${server.nCtx.toLocaleString('it-IT')} token` : '—'}</dd>
            <dt>Velocità</dt>
            <dd className="mono">{tps != null ? `${tps.toFixed(1)} tok/s` : '—'}</dd>
            <dt>VRAM</dt>
            <dd className="srv-vram">
              <span className="vram-bar" aria-hidden="true">
                <span className={cx('vram-fill', `fill-${vramTone}`)} style={{ width: `${vramPct}%` }} />
              </span>
              <span className="mono" title={gpu ? `${gpu.name} · ${gpu.utilPct}% GPU · ${gpu.tempC ?? '—'} °C` : undefined}>
                {gpu ? `${mibToGb(gpu.memUsedMiB)} / ${mibToGb(gpu.memTotalMiB).replace(/\.0$/, '')} GB` : 'n/d'}
              </span>
            </dd>
          </dl>
          {server.state === 'error' && server.lastError && <p className="srv-error">{server.lastError}</p>}
          <div className="srv-actions">
            {canStart && (
              <Button variant="primary" icon={Play} disabled={busy} onClick={() => void act('start')}>
                Avvia
              </Button>
            )}
            {canStop && (
              <>
                <Button icon={Square} disabled={busy} onClick={() => void act('stop')}>
                  Ferma
                </Button>
                <Button icon={RotateCw} disabled={busy} onClick={() => void act('restart')}>
                  Riavvia
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              icon={ScrollText}
              className="srv-log"
              onClick={() => {
                showDrawerTab('logs');
                close();
              }}
            >
              Apri log
            </Button>
          </div>
        </div>
      )}
    </Popover>
  );
}

// ------------------------------------------------------------------ project name + worktree chip/menu
function WorktreeMenuRow({ wt, close }: { wt: Worktree; close: () => void }) {
  const toast = useStore((s) => s.toast);
  const askConfirm = useStore((s) => s.askConfirm);
  const openDialog = useStore((s) => s.openDialog);
  const refresh = useStore((s) => s.refreshWorktrees);
  const label = wt.branch ?? basename(wt.path);

  const switchTo = async () => {
    close();
    if (wt.isActive) return;
    try {
      await api.git.switchWorktree(wt.path);
    } catch (e) {
      toast('error', cleanError(e));
    }
  };
  const remove = () => {
    close();
    askConfirm({
      title: `Rimuovere “${label}”?`,
      message: 'Il worktree viene eliminato dal disco. Le modifiche non committate andranno perse; il branch viene mantenuto.',
      confirmLabel: 'Rimuovi worktree',
      destructive: true,
      onConfirm: async () => {
        await api.git.removeWorktree(wt.path, { deleteBranch: false });
        await refresh();
      },
    });
  };

  return (
    <div className="wt-item">
      <button type="button" role="menuitemradio" aria-checked={wt.isActive} className="menu-item wt-main" title={wt.path} onClick={() => void switchTo()}>
        <span className="menu-check">{wt.isActive && <Ic icon={Check} size={14} />}</span>
        <span className="menu-main">
          <span className="menu-head truncate">{label}</span>
          <span className="menu-desc truncate">{wt.isMain ? 'principale' : shortPath(wt.path, 2)}</span>
        </span>
      </button>
      {!wt.isMain && (
        <span className="wt-actions">
          <button
            type="button"
            role="menuitem"
            className="wt-act"
            aria-label={`Merge di ${label} nella main`}
            title="Merge nella main"
            onClick={() => {
              close();
              openDialog({ kind: 'merge', path: wt.path, branch: wt.branch });
            }}
          >
            <Ic icon={GitMerge} size={14} />
          </button>
          {!wt.isActive && (
            <button type="button" role="menuitem" className="wt-act is-danger" aria-label={`Rimuovi ${label}`} title="Rimuovi worktree" onClick={remove}>
              <Ic icon={Trash2} size={14} />
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function ProjectChip() {
  const workspace = useStore((s) => s.workspace);
  const git = useStore((s) => s.git);
  const worktrees = useStore((s) => s.worktrees);
  const openDialog = useStore((s) => s.openDialog);
  if (!workspace) return <span className="ws-chip"><span className="ws-name">cuckCoDe</span></span>;
  const projectName = basename(workspace.mainWorktree ?? workspace.root);
  const branch = git?.branch ?? workspace.branch ?? null;

  return (
    <div className="ws-chip">
      <span className="ws-name truncate" title={workspace.root}>
        {projectName}
      </span>
      {workspace.isGit && (
        <Popover
          placement="bottom-start"
          panelClassName="wt-menu"
          trigger={({ toggle, open, ...aria }) => (
            <button
              type="button"
              className={cx('wt-chip', open && 'is-open')}
              data-testid="worktree-chip"
              title={`Branch ${branch ?? 'sconosciuto'}${workspace.isWorktree ? ' (worktree)' : ''}: clic per i worktree`}
              onClick={toggle}
              {...aria}
            >
              <Ic icon={GitBranch} size={13} />
              <span className="truncate">{branch ?? 'senza branch'}</span>
              {workspace.isWorktree && <span className="tag">worktree</span>}
              <Ic icon={ChevronDown} size={12} />
            </button>
          )}
        >
          {(close) => (
            <>
              <div className="menu-title">Worktree</div>
              {worktrees.map((wt) => (
                <WorktreeMenuRow key={wt.path} wt={wt} close={close} />
              ))}
              <div className="menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => {
                  close();
                  openDialog({ kind: 'newWorktree' });
                }}
              >
                <span className="menu-check">
                  <Ic icon={Plus} size={14} />
                </span>
                <span className="menu-main">Nuovo worktree…</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ toolbar
function ChatTitle() {
  const title = useStore((s) => {
    const root = activeProjectRoot(s);
    const id = s.activeChat?.chatId;
    if (!root || !id) return 'Nuova chat';
    const hit = Object.entries(s.chats).find(([r]) => samePath(r, root))?.[1]?.find((c) => c.id === id);
    return hit?.title ?? 'Nuova chat';
  });
  return (
    <h1 className="chat-title truncate" title={title}>
      {title}
    </h1>
  );
}

export function Toolbar() {
  const sidebarVisible = useStore((s) => s.sidebarVisible);
  const rightVisible = useStore((s) => s.rightVisible);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const toggleRight = useStore((s) => s.toggleRight);
  const drawerOpen = useStore((s) => s.drawerOpen);
  const toggleDrawer = useStore((s) => s.toggleDrawer);
  const openDialog = useStore((s) => s.openDialog);

  return (
    <header className="toolbar" data-testid="toolbar">
      <IconButton icon={PanelLeft} label="Barra laterale (Ctrl+B)" active={sidebarVisible} aria-pressed={sidebarVisible} onClick={toggleSidebar} />
      <ProjectChip />
      <ChatTitle />
      <ServerPill />
      <div className="toolbar-actions">
        <IconButton icon={Zap} label="Beast mode: chiudi le app non necessarie e libera RAM/VRAM per il modello" data-testid="beast-mode" onClick={() => openDialog({ kind: 'beast' })} />
        <IconButton icon={PanelBottom} label="Terminale e log (Ctrl+J)" active={drawerOpen} data-testid="drawer-toggle" aria-pressed={drawerOpen} onClick={toggleDrawer} />
        <IconButton icon={PanelRight} label="Pannello destro (Ctrl+Alt+B)" active={rightVisible} data-testid="right-toggle" aria-pressed={rightVisible} onClick={toggleRight} />
      </div>
    </header>
  );
}
