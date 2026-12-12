import { BookOpen, CheckCircle2, ChevronRight, Circle, CircleCheck, CircleDot, FileUp, Globe, Target } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import type { GoalPhase } from '../../../shared/types';
import { SLASH_COMMANDS } from '../../../shared/modes';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { basename } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Button } from '../ui/Button';
import { OpenInObsidian } from '../ui/OpenInObsidian';
import { Ic } from '../ui/Ic';
import { Composer } from './Composer';
import { AssistantBlock, SystemRow, ToolCard, UserBubble } from './Messages';

const PHASE_LABEL: Record<GoalPhase, string> = {
  working: 'Lavoro',
  audit: 'Audit',
  done: 'Completato',
  blocked: 'Bloccato',
  stopped: 'Fermato',
  max_cycles: 'Cicli esauriti',
};
const PHASE_TONE: Record<GoalPhase, string> = {
  working: 'tone-accent',
  audit: 'tone-amber',
  done: 'tone-green',
  blocked: 'tone-red',
  stopped: 'tone-grey',
  max_cycles: 'tone-amber',
};

function GoalBanner() {
  const goal = useStore((s) => s.agent.goal);
  const running = useStore((s) => s.agent.running);
  const stop = useStore((s) => s.stopAgent);
  if (!goal) return null;
  const live = goal.phase === 'working' || goal.phase === 'audit';
  return (
    <div className="goal-banner" data-testid="goal-banner" role="status">
      <Ic icon={Target} className="goal-icon" />
      <span className="goal-text truncate" title={goal.text}>
        {goal.text}
      </span>
      <span className="goal-cycle mono">
        Ciclo {goal.cycle}{goal.maxCycles > 0 ? `/${goal.maxCycles}` : ''}
      </span>
      <span className={`goal-phase ${PHASE_TONE[goal.phase]}`}>{PHASE_LABEL[goal.phase]}</span>
      {live && running && (
        <Button variant="secondary" onClick={stop}>
          Stop
        </Button>
      )}
    </div>
  );
}

function PlanBar() {
  const planReady = useStore((s) => s.agent.planReady);
  const planNotePath = useStore((s) => s.agent.planNotePath);
  const toast = useStore((s) => s.toast);
  if (!planReady) return null;
  return (
    <div className="plan-bar" role="status">
      <Ic icon={CircleCheck} className="tone-green" />
      <span className="plan-text">Piano pronto</span>
      {planNotePath && <OpenInObsidian path={planNotePath} />}
      <Button variant="primary" onClick={() => api.agent.approvePlan().catch((e: unknown) => toast('error', cleanError(e)))}>
        Approva ed esegui
      </Button>
    </div>
  );
}

function TodoStrip() {
  const todos = useStore((s) => s.agent.todos);
  const [open, setOpen] = useState(false);
  if (todos.length === 0) return null;
  const done = todos.filter((t) => t.status === 'done').length;
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending');
  return (
    <div className="todo-wrap">
      <section className="todo-strip" data-testid="todo-strip" aria-label="Checklist dell’agente">
        <button type="button" className="todo-strip-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Ic icon={ChevronRight} size={14} className={cx('chev', open && 'is-open')} />
          <span className="todo-strip-title">Checklist</span>
          <span className="todo-count mono">
            {done}/{todos.length}
          </span>
          <span className="todo-progress" aria-hidden="true">
            <span style={{ width: `${(done / todos.length) * 100}%` }} />
          </span>
          {!open && current && <span className="todo-current truncate">{current.title}</span>}
        </button>
        {open && (
          <ul className="todo-list">
            {todos.map((t) => (
              <li key={t.id} className={cx('todo', `todo-${t.status}`)}>
                <Ic icon={t.status === 'done' ? CheckCircle2 : t.status === 'in_progress' ? CircleDot : Circle} className="todo-icon" />
                <span className="todo-text">{t.title}</span>
                <span className="sr-only">{t.status === 'done' ? 'completata' : t.status === 'in_progress' ? 'in corso' : 'da fare'}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/** Drop a .md/.canvas note on the chat: inspect it, then ask for confirmation in the goal-drop sheet. */
function useNoteDrop() {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const toast = useStore((s) => s.toast);
  const openDialog = useStore((s) => s.openDialog);

  const handlers = {
    onDragEnter: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth.current += 1;
      setOver(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      const file = Array.from(e.dataTransfer.files).find((f) => /\.(md|canvas)$/i.test(f.name));
      if (!file) {
        toast('warn', 'Trascina una nota .md o .canvas per avviare /goal.');
        return;
      }
      let path = '';
      try {
        path = api.app.getPathForFile(file);
      } catch {
        /* handled below */
      }
      if (!path) {
        toast('error', 'Percorso del file non disponibile.');
        return;
      }
      api.vault
        .inspectNote(path)
        .then((info) => openDialog({ kind: 'goalDrop', info }))
        .catch((err: unknown) => toast('error', cleanError(err)));
    },
  };
  return { over, handlers };
}

const EMPTY_COMMANDS = ['/goal', '/no-question', '/plan', '/ask', '/review', '/debug', '/grill-me', '/approve', '/compact'];

const nfNotes = new Intl.NumberFormat('it-IT', { useGrouping: 'always' });

function EmptyChat() {
  const name = useStore((s) => (s.workspace ? basename(s.workspace.mainWorktree ?? s.workspace.root) : null));
  const vault = useStore((s) => s.vaultInfo);
  const cmds = SLASH_COMMANDS.filter((c) => EMPTY_COMMANDS.includes(c.cmd));
  const vaultSummary =
    vault?.path && vault.source !== 'none'
      ? `${basename(vault.path)} · ${nfNotes.format(vault.noteCount)} note (${vault.source === 'dedicated' ? 'dedicato' : 'globale'})`
      : 'Non collegato (configurabile nel tab Vault Brain)';

  return (
    <div className="chat-empty">
      <div className="chat-empty-head">
        <h2>{name ? `Nuova chat · ${name}` : 'Nuova chat'}</h2>
        <p className="chat-empty-sub">
          {name
            ? 'Descrivi l’obiettivo in linguaggio naturale: l’agente consulta il vault e la documentazione web, pianifica, modifica il codice e verifica i risultati.'
            : 'Puoi chattare subito usando Vault Brain e Ricerca Web, oppure aggiungere una cartella con “Nuovo progetto…” per lavorare sul codice.'}
        </p>
      </div>
      <dl className="empty-engines" aria-label="Fonti attive dell’agente">
        <div className="empty-engine">
          <dt>
            <Ic icon={BookOpen} size={14} />
            Vault Brain
          </dt>
          <dd className="truncate" title={vault?.path ?? undefined}>
            {vaultSummary}
          </dd>
        </div>
        <div className="empty-engine">
          <dt>
            <Ic icon={Globe} size={14} />
            Ricerca Web
          </dt>
          <dd>Attiva · documentazione ufficiale e fonti live</dd>
        </div>
      </dl>
      <p className="chat-empty-hint">I compiti partono come /goal; per una risposta semplice usa /ask.</p>
      <p className="chat-empty-hint">Comandi singoli, utilizzabili ovunque nel messaggio (digita / per i comandi o [[ per una nota):</p>
      <dl className="cmd-list">
        {cmds.map((c) => (
          <div key={c.cmd} className="cmd-row">
            <dt className="mono">
              {c.cmd}
              {c.args && <span className="cmd-args"> {c.args}</span>}
            </dt>
            <dd>{c.description}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function pendingLabel(phase: string): string {
  switch (phase) {
    case 'compacting':
      return 'Compattazione del contesto…';
    case 'tool':
      return 'Esecuzione strumento…';
    case 'awaiting_approval':
      return 'In attesa di approvazione…';
    case 'thinking':
      return 'Qwen4 sta ragionando…';
    default:
      return 'Qwen4 sta elaborando…';
  }
}

function MessageList() {
  const messages = useStore((s) => s.messages);
  const running = useStore((s) => s.agent.running);
  const phase = useStore((s) => s.agent.phase);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const last = messages[messages.length - 1];
  const alreadyLive =
    (last?.kind === 'assistant' && last.streaming) ||
    (last?.kind === 'tool' && (last.status === 'running' || last.status === 'pending_approval'));
  const showPending = running && !alreadyLive;

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, showPending, phase]);

  return (
    <div
      className="messages"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      {messages.length === 0 ? (
        <EmptyChat />
      ) : (
        <div className="messages-inner" role="log" aria-label="Conversazione" aria-live="off">
          {messages.map((m) => {
            switch (m.kind) {
              case 'user':
                return <UserBubble key={m.id} m={m} />;
              case 'assistant':
                return <AssistantBlock key={m.id} m={m} />;
              case 'tool':
                return <ToolCard key={m.id} m={m} />;
              case 'system':
                return <SystemRow key={m.id} m={m} />;
            }
          })}
          {showPending && (
            <div className="msg agent-pending" data-testid="agent-pending" role="status">
              <span className="spinner" aria-hidden="true" />
              <span>{pendingLabel(phase)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatView() {
  const { over, handlers } = useNoteDrop();
  return (
    <main className="chat" data-testid="chat" aria-label="Chat" {...handlers}>
      <GoalBanner />
      <PlanBar />
      <MessageList />
      <TodoStrip />
      <Composer />
      {over && (
        <div className="drop-overlay" data-testid="drop-overlay" aria-hidden="true">
          <span className="drop-overlay-label">
            <Ic icon={FileUp} />
            Rilascia una nota .md o .canvas per avviare /goal
          </span>
        </div>
      )}
    </main>
  );
}
