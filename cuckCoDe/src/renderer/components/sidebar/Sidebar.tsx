import { ChevronRight, ExternalLink, Folder, FolderPlus, FolderX, MoreHorizontal, Monitor, Moon, Pencil, Settings as SettingsIcon, SquarePen, Sun, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ChatSummary, ProjectInfo, ThemeSetting } from '../../../shared/types';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { formatRelativeShort, samePath } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Ic } from '../ui/Ic';
import { Popover } from '../ui/Popover';
import { SegmentedControl } from '../ui/SegmentedControl';

const MAX_CHATS = 6;
const NO_COLLAPSED: string[] = [];
const NO_CHATS: ChatSummary[] = [];

const THEMES: Array<{ value: ThemeSetting; label: string; icon: typeof Sun }> = [
  { value: 'system', label: 'Sistema', icon: Monitor },
  { value: 'light', label: 'Chiaro', icon: Sun },
  { value: 'dark', label: 'Scuro', icon: Moon },
];

/** Re-render every 30 s so "ora" / "5 min" stay fresh. */
function useMinuteTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);
  return now;
}

function RowMenu({ label, children }: { label: string; children: (close: () => void) => React.ReactNode }) {
  return (
    <Popover
      fixed
      placement="bottom-end"
      className="row-menu"
      panelClassName="row-menu-panel"
      trigger={({ toggle, open, ...aria }) => (
        <button type="button" className={cx('row-more', open && 'is-open')} aria-label={label} title={label} onClick={toggle} {...aria}>
          <Ic icon={MoreHorizontal} />
        </button>
      )}
    >
      {children}
    </Popover>
  );
}

function MenuItem({ icon, children, danger, onClick }: { icon: typeof Pencil; children: string; danger?: boolean; onClick: () => void }) {
  return (
    <button type="button" role="menuitem" className={cx('menu-item', danger && 'is-danger')} onClick={onClick}>
      <span className="menu-check">
        <Ic icon={icon} size={14} />
      </span>
      <span className="menu-main">{children}</span>
    </button>
  );
}

function ChatRow({ chat, active, now }: { chat: ChatSummary; active: boolean; now: number }) {
  const openChat = useStore((s) => s.openChat);
  const renameChat = useStore((s) => s.renameChat);
  const deleteChat = useStore((s) => s.deleteChat);
  const askConfirm = useStore((s) => s.askConfirm);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(chat.title);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);

  const commit = () => {
    setEditing(false);
    if (draft.trim() && draft.trim() !== chat.title) void renameChat(chat.projectRoot, chat.id, draft);
  };

  const remove = () =>
    askConfirm({
      title: `Eliminare “${chat.title}”?`,
      message: 'La chat viene eliminata dal disco e non può essere recuperata.',
      confirmLabel: 'Elimina chat',
      destructive: true,
      onConfirm: () => deleteChat(chat.projectRoot, chat.id),
    });

  return (
    <li>
      <div className={cx('row chat-row', active && 'is-active', editing && 'is-editing')} data-testid="chat-row" data-active={active ? 'true' : undefined}>
        {editing ? (
          <input
            ref={input}
            className="row-input"
            aria-label="Nuovo titolo della chat"
            value={draft}
            maxLength={80}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') commit();
              else if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(chat.title);
                setEditing(false);
              }
            }}
          />
        ) : (
          <>
            <button type="button" className="row-main" data-nav="chat" aria-current={active ? 'true' : undefined} title={chat.title} onClick={() => void openChat(chat.projectRoot, chat.id)}>
              <span className="row-title truncate">{chat.title}</span>
              <span className="row-time">{formatRelativeShort(chat.updatedAt, now)}</span>
            </button>
            <RowMenu label={`Azioni per la chat “${chat.title}”`}>
              {(close) => (
                <>
                  <MenuItem
                    icon={Pencil}
                    onClick={() => {
                      close();
                      setDraft(chat.title);
                      setEditing(true);
                    }}
                  >
                    Rinomina
                  </MenuItem>
                  <MenuItem
                    icon={Trash2}
                    danger
                    onClick={() => {
                      close();
                      remove();
                    }}
                  >
                    Elimina…
                  </MenuItem>
                </>
              )}
            </RowMenu>
          </>
        )}
      </div>
    </li>
  );
}

function ProjectGroup({ project, now }: { project: ProjectInfo; now: number }) {
  const collapsedList = useStore((s) => s.settings?.collapsedProjects) ?? NO_COLLAPSED;
  const chats = useStore((s) => s.chats[project.root]) ?? NO_CHATS;
  const activeChat = useStore((s) => s.activeChat);
  const setCollapsed = useStore((s) => s.setCollapsed);
  const newChat = useStore((s) => s.newChat);
  const removeProject = useStore((s) => s.removeProject);
  const askConfirm = useStore((s) => s.askConfirm);
  const toast = useStore((s) => s.toast);
  const [showAll, setShowAll] = useState(false);

  const collapsed = collapsedList.some((r) => samePath(r, project.root));
  const isActiveProject = samePath(activeChat?.projectRoot, project.root);
  const visible = showAll ? chats : chats.slice(0, MAX_CHATS);
  const hidden = chats.length - visible.length;

  const reveal = async () => {
    try {
      await api.app.revealPath(project.root);
    } catch (e) {
      toast('error', cleanError(e));
    }
  };
  const remove = () =>
    askConfirm({
      title: `Rimuovere “${project.name}” dalla lista?`,
      message: 'Il progetto sparisce solo dalla barra laterale: i file e le chat salvate sul disco restano dove sono.',
      confirmLabel: 'Rimuovi dalla lista',
      destructive: true,
      onConfirm: () => removeProject(project.root),
    });

  return (
    <li className="project">
      <div className={cx('row project-row', isActiveProject && 'is-current', project.missing && 'is-missing')} data-testid="project-row">
        <button
          type="button"
          className="row-main"
          data-nav="project"
          aria-expanded={!collapsed}
          title={project.missing ? `${project.root} (cartella non trovata)` : project.root}
          onClick={() => void setCollapsed(project.root, !collapsed)}
        >
          <Ic icon={ChevronRight} size={12} className={cx('chev', !collapsed && 'is-open')} />
          <Ic icon={project.missing ? FolderX : Folder} size={15} className="row-icon" />
          <span className="row-title truncate">{project.name}</span>
        </button>
        <RowMenu label={`Azioni per il progetto “${project.name}”`}>
          {(close) => (
            <>
              <MenuItem
                icon={SquarePen}
                onClick={() => {
                  close();
                  void newChat(project.root);
                }}
              >
                Nuova chat qui
              </MenuItem>
              <MenuItem
                icon={ExternalLink}
                onClick={() => {
                  close();
                  void reveal();
                }}
              >
                Apri in Esplora risorse
              </MenuItem>
              <MenuItem
                icon={Trash2}
                danger
                onClick={() => {
                  close();
                  remove();
                }}
              >
                Rimuovi dalla lista…
              </MenuItem>
            </>
          )}
        </RowMenu>
      </div>
      {!collapsed && (
        <ul className="chat-list" aria-label={`Chat di ${project.name}`}>
          {visible.map((c) => (
            <ChatRow key={c.id} chat={c} active={isActiveProject && activeChat?.chatId === c.id} now={now} />
          ))}
          {chats.length === 0 && <li className="side-empty">Nessuna chat salvata</li>}
          {(hidden > 0 || (showAll && chats.length > MAX_CHATS)) && (
            <li>
              <button type="button" className="show-more" data-nav="more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Mostra meno' : `Mostra altre ${hidden}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

/** Up/Down/Home/End move between rows; Left/Right collapse/expand the focused project. */
function onNavKey(e: KeyboardEvent<HTMLElement>, setCollapsed: (root: string, c: boolean) => Promise<void>, projects: ProjectInfo[]) {
  const target = e.target as HTMLElement;
  if (target.tagName === 'INPUT') return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-nav]')];
  const idx = items.indexOf(target);
  if (idx < 0) return;
  let next = -1;
  if (e.key === 'ArrowDown') next = Math.min(items.length - 1, idx + 1);
  else if (e.key === 'ArrowUp') next = Math.max(0, idx - 1);
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && target.dataset.nav === 'project') {
    const root = projects[items.filter((i) => i.dataset.nav === 'project').indexOf(target)]?.root;
    const open = target.getAttribute('aria-expanded') === 'true';
    if (root && (e.key === 'ArrowLeft') === open) {
      e.preventDefault();
      void setCollapsed(root, open);
    }
    return;
  } else return;
  e.preventDefault();
  items[next]?.focus();
}

export function Sidebar() {
  const projects = useStore((s) => s.projects);
  const newChat = useStore((s) => s.newChat);
  const addProject = useStore((s) => s.addProject);
  const setCollapsed = useStore((s) => s.setCollapsed);
  const setTheme = useStore((s) => s.setTheme);
  const theme = useStore((s) => s.settings?.theme ?? 'system');
  const openDialog = useStore((s) => s.openDialog);
  const now = useMinuteTick();

  return (
    <aside className="sidebar" data-testid="sidebar" aria-label="Barra laterale">
      <div className="side-top">
        <button type="button" className="side-action" data-testid="new-chat" onClick={() => void newChat()}>
          <Ic icon={SquarePen} />
          <span>Nuova chat</span>
        </button>
        <button type="button" className="side-action" data-testid="new-project" onClick={() => void addProject()}>
          <Ic icon={FolderPlus} />
          <span>Nuovo progetto…</span>
        </button>
      </div>
      <nav className="side-projects" aria-label="Progetti e chat" onKeyDown={(e) => onNavKey(e, setCollapsed, projects)}>
        <h2 className="side-label">Progetti</h2>
        {projects.length === 0 ? (
          <div className="side-empty-box">
            <p className="side-empty">Nessun progetto collegato.</p>
            <p className="side-empty-hint">Apri una cartella con “Nuovo progetto…” per lavorare sul codice e salvare le chat per progetto.</p>
          </div>
        ) : (
          <ul className="project-list">
            {projects.map((p) => (
              <ProjectGroup key={p.root} project={p} now={now} />
            ))}
          </ul>
        )}
      </nav>
      <div className="side-foot">
        <button type="button" className="side-action" data-testid="open-settings" onClick={() => openDialog({ kind: 'settings' })}>
          <Ic icon={SettingsIcon} />
          <span>Impostazioni</span>
        </button>
        <SegmentedControl<ThemeSetting>
          fill
          size="sm"
          ariaLabel="Tema"
          testId="theme-switch"
          value={theme}
          onChange={setTheme}
          options={THEMES.map((t) => ({
            value: t.value,
            label: (
              <>
                <Ic icon={t.icon} size={13} />
                {t.label}
              </>
            ),
            ariaLabel: `Tema ${t.label}`,
            title: `Tema: ${t.label}`,
          }))}
        />
      </div>
    </aside>
  );
}
