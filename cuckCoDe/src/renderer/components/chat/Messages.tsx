import { memo, useMemo, useState, type MouseEvent } from 'react';
import {
  BookmarkPlus,
  BookOpen,
  Brain,
  Check,
  ChevronRight,
  Copy,
  FilePen,
  FilePlus,
  FileText,
  FolderTree,
  GitBranch,
  GitCompare,
  Globe,
  Link2,
  ListChecks,
  Search,
  ShieldCheck,
  SquareTerminal,
  Undo2,
  X,
  ExternalLink,
  type LucideIcon,
} from 'lucide-react';
import type { AssistantMessage, SystemMessage, ToolDiff, ToolMessage, ToolStatus, UserMessage } from '../../../shared/types';
import { MODES, modeFromSlash, parseSlash } from '../../../shared/modes';
import { displayNoteTitle, formatDuration, wordCount } from '../../lib/format';
import { renderMarkdown } from '../../lib/markdown';
import { useStore } from '../../lib/store';
import { cleanError } from '../../lib/errors';
import { copyToClipboard } from '../../lib/clipboard';
import { cx } from '../../lib/cx';
import { InlineRows } from '../panels/DiffView';
import { Button } from '../ui/Button';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';
import { OpenInObsidian } from '../ui/OpenInObsidian';

const TOOL_ICONS: Record<string, LucideIcon> = {
  read_file: FileText,
  list_dir: FolderTree,
  search_files: Search,
  write_file: FilePlus,
  edit_file: FilePen,
  run_command: SquareTerminal,
  update_todo: ListChecks,
  git_status: GitBranch,
  git_diff: GitCompare,
  vault_search: BookOpen,
  vault_read: FileText,
  vault_propose_note: FilePlus,
  web_search: Globe,
  web_fetch: Link2,
  memory_search: Brain,
  memory_save: BookmarkPlus,
  memory_list_chats: Brain,
  fresh_eyes_audit: ShieldCheck,
};

const WEB_SOURCE_LABEL: Record<string, string> = {
  web: 'Web',
  news: 'Notizie',
  wiki: 'Wikipedia',
  github: 'GitHub',
};

interface WebSourceItem {
  title: string;
  host: string;
  url: string;
  snippet: string;
}

function safeHost(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return null;
  }
}

function stripUntrustedFrame(text: string): string {
  return text
    .replace(/^\[(?:CONTENUTO WEB ESTERNO|output del tool)[^\]]*\]\s*/i, '')
    .replace(/\s*\[\/?(?:FINE )?CONTENUTO WEB ESTERNO[^\]]*\]\s*$/i, '')
    .trim();
}

/** Extracts readable source rows from web_search output (plain text only, never raw HTML). */
function parseWebSources(output: string): WebSourceItem[] {
  const clean = stripUntrustedFrame(output);
  if (!clean) return [];
  const items: WebSourceItem[] = [];
  const seen = new Set<string>();
  const lines = clean.split(/\r?\n/);

  for (let i = 0; i < lines.length && items.length < 8; i++) {
    const line = lines[i].trim();
    const md = /^(?:\d+[.)]\s+|-\s+)?\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s*[—–-]\s*(.*))?$/i.exec(line);
    if (md) {
      const host = safeHost(md[2]);
      if (host && !seen.has(md[2])) {
        seen.add(md[2]);
        const nextLine = (lines[i + 1] ?? '').trim();
        const extra = !md[3] && nextLine && !/^(?:\d+[.)]\s+|-\s+|https?:\/\/|URL:)/i.test(nextLine) ? nextLine : '';
        items.push({ title: md[1].trim(), host, url: md[2], snippet: (md[3] ?? extra).trim() });
      }
      continue;
    }
    const numbered = /^\d+[.)]\s+(.+)$/.exec(line);
    if (numbered) {
      let url = '';
      let snippet = '';
      for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
        const sub = lines[j].trim();
        if (!sub || /^\d+[.)]\s+/.test(sub)) break;
        const urlMatch = /^(?:URL:\s*)?(https?:\/\/\S+)$/i.exec(sub);
        if (urlMatch && !url) url = urlMatch[1];
        else if (!snippet) snippet = sub.replace(/^(?:Estratto|Snippet|Descrizione):\s*/i, '');
      }
      const host = url ? safeHost(url) : null;
      if (host && !seen.has(url)) {
        seen.add(url);
        items.push({ title: numbered[1].trim(), host, url, snippet });
      }
    }
  }
  return items;
}

function webBadgeOf(m: ToolMessage): string | null {
  if (m.tool === 'web_search') {
    const src = typeof m.args.source === 'string' ? m.args.source.toLowerCase() : 'web';
    return WEB_SOURCE_LABEL[src] ?? 'Web';
  }
  if (m.tool === 'web_fetch') {
    const url = typeof m.args.url === 'string' ? m.args.url : '';
    return safeHost(url) ?? 'Pagina web';
  }
  return null;
}

/** One-shot commands that get a small label above the user bubble. */
const ONE_SHOT = new Set(['goal', 'no-question', 'plan', 'ask', 'review', 'debug', 'grill']);

function commandOf(m: UserMessage): { slash: string; body: string } | null {
  const parsed = parseSlash(m.text);
  const mode = parsed ? modeFromSlash(parsed.cmd) : null;
  if (parsed && mode && ONE_SHOT.has(mode)) return { slash: MODES.find((x) => x.id === mode)?.slash ?? parsed.cmd, body: parsed.args || m.text };
  // The backend may store the text without the command: fall back to the message mode.
  if (ONE_SHOT.has(m.mode)) return { slash: MODES.find((x) => x.id === m.mode)?.slash ?? `/${m.mode}`, body: m.text };
  return null;
}

function renderUserText(body: string) {
  const parts = body.split(/(\[\[[^[\]\n]+\]\])/g);
  if (parts.length === 1) return body;
  return parts.map((part, i) => {
    const m = /^\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]$/.exec(part);
    if (!m) return part;
    const label = displayNoteTitle((m[2] ?? m[1]).trim());
    return (
      <span key={`${i}-${part}`} className="wiki-ref" title={part}>
        <Ic icon={BookOpen} size={12} />
        <span>{label}</span>
      </span>
    );
  });
}

export const UserBubble = memo(function UserBubble({ m }: { m: UserMessage }) {
  const [copied, setCopied] = useState(false);
  const running = useStore((s) => s.agent.running);
  const undoPrompt = useStore((s) => s.undoPrompt);
  const toast = useStore((s) => s.toast);
  const cmd = useMemo(() => commandOf(m), [m]);
  const body = cmd?.body ?? m.text;
  const content = useMemo(() => renderUserText(body), [body]);

  const copy = () => {
    void copyToClipboard(m.text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch((e: unknown) => toast('error', cleanError(e)));
  };

  return (
    <div className="msg msg-user">
      {cmd && <span className="msg-meta mono">{cmd.slash}</span>}
      <div className="user-bubble selectable">{content}</div>
      <div className="msg-foot user-foot">
        <button type="button" className="foot-btn" data-testid="user-copy" aria-label="Copia il prompt" title="Copia il prompt" onClick={copy}>
          <Ic icon={copied ? Check : Copy} size={13} />
          {copied ? 'Copiato' : 'Copia'}
        </button>
        <button
          type="button"
          className="foot-btn"
          data-testid="user-undo"
          aria-label="Annulla questo prompt e riportalo nell’editor"
          title={running ? 'Ferma prima l’agente per fare Undo' : 'Annulla da questo prompt e riportalo nell’editor'}
          disabled={running}
          onClick={() => void undoPrompt(m.id)}
        >
          <Ic icon={Undo2} size={13} />
          Undo
        </button>
      </div>
    </div>
  );
});

function onMarkdownClick(e: MouseEvent<HTMLDivElement>) {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-copy]');
  if (!btn) return;
  const code = btn.closest('.code-block')?.querySelector('pre code')?.textContent ?? '';
  void copyToClipboard(code).then(() => {
    btn.textContent = 'Copiato';
    window.setTimeout(() => (btn.textContent = 'Copia'), 1400);
  });
}

/** Last ~140 characters of the reasoning on a single line (live preview while streaming). */
function reasoningPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `…${flat.slice(-140)}` : flat;
}

export const AssistantBlock = memo(function AssistantBlock({ m }: { m: AssistantMessage }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const html = useMemo(() => renderMarkdown(m.text), [m.text]);
  const phase = useStore((s) => s.agent.phase);
  const toast = useStore((s) => s.toast);
  const words = wordCount(m.reasoning);
  const waiting = m.streaming && !m.text && !m.reasoning;
  const thinkingNow = m.streaming && !m.text;
  const preview = useMemo(() => (thinkingNow && !open ? reasoningPreview(m.reasoning) : ''), [m.reasoning, thinkingNow, open]);

  const copy = () => {
    void copyToClipboard(m.text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch((e: unknown) => toast('error', cleanError(e)));
  };

  return (
    <div className="msg msg-assistant">
      {m.reasoning && (
        <div className="reasoning">
          <button type="button" className="reasoning-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            <Ic icon={ChevronRight} size={14} className={cx('chev', open && 'is-open')} />
            <span className="reasoning-label">Ragionamento</span>
            {preview ? <span className="reasoning-preview truncate">{preview}</span> : !thinkingNow && <span className="reasoning-count">{words} parole</span>}
          </button>
          {open && <div className="reasoning-body selectable">{m.reasoning}</div>}
        </div>
      )}
      {m.text && <div className="md selectable" onClick={onMarkdownClick} dangerouslySetInnerHTML={{ __html: html }} />}
      {waiting && <span className="msg-caption">{phase === 'thinking' ? 'Sto ragionando…' : 'Sto scrivendo…'}</span>}
      {m.streaming && m.text && <span className="cursor" aria-label="In generazione" />}
      {!m.streaming && m.text && (
        <div className="msg-foot">
          {m.tokPerSec != null && <span className="msg-caption mono">{m.tokPerSec.toFixed(1)} tok/s</span>}
          <button type="button" className="foot-btn" aria-label="Copia la risposta" onClick={copy}>
            <Ic icon={Copy} size={13} />
            {copied ? 'Copiato' : 'Copia'}
          </button>
        </div>
      )}
    </div>
  );
});

export const SystemRow = memo(function SystemRow({ m }: { m: SystemMessage }) {
  return (
    <div className={cx('msg msg-system', `sys-${m.level}`)}>
      {m.text}
      {m.notePath && (
        <div className="sys-note-action">
          <OpenInObsidian path={m.notePath} />
        </div>
      )}
    </div>
  );
});

function StatusBadge({ status, durationMs }: { status: ToolStatus; durationMs: number | null }) {
  const dur = durationMs != null ? <span className="tool-dur">{formatDuration(durationMs)}</span> : null;
  switch (status) {
    case 'running':
      return (
        <span className="tool-status">
          <span className="spinner" aria-hidden="true" />
          <span className="tone-accent">In corso</span>
        </span>
      );
    case 'done':
      return (
        <span className="tool-status">
          <Ic icon={Check} size={14} className="tone-green" />
          {dur}
        </span>
      );
    case 'error':
      return (
        <span className="tool-status tone-red">
          <Ic icon={X} size={14} />
          Errore {dur}
        </span>
      );
    case 'rejected':
      return <span className="tool-status tone-grey">Rifiutato</span>;
    case 'blocked':
      return <span className="tool-status tone-amber">Bloccato</span>;
    case 'pending_approval':
      return <span className="tool-status tone-amber">In attesa</span>;
  }
}

function ArgsView({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (!entries.length) return null;
  return (
    <dl className="args">
      {entries.map(([k, v]) => (
        <div key={k} className="arg">
          <dt>{k}</dt>
          <dd className="mono selectable">{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

const DIFF_PREVIEW_LINES = 12;

/** Green/red inline diff of an edit_file / write_file call, compressed to 12 lines until expanded. */
function ToolDiffView({ diff }: { diff: ToolDiff }) {
  const [all, setAll] = useState(false);
  const total = diff.hunks.reduce((n, h) => n + h.lines.length, 0);
  const hidden = Math.max(0, total - DIFF_PREVIEW_LINES);
  return (
    <div className="tool-diff" data-testid="tool-diff">
      <div className="tool-diff-scroll diff-body">
        <InlineRows hunks={diff.hunks} limit={all ? Infinity : DIFF_PREVIEW_LINES} />
      </div>
      <div className="tool-diff-foot">
        <span className="mono tool-diff-stat">
          <span className="stat-add">+{diff.added}</span> <span className="stat-del">−{diff.deleted}</span>
        </span>
        {diff.truncated && <span className="tool-diff-note">Diff troncato</span>}
        {hidden > 0 && (
          <button type="button" className="tool-diff-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? 'Comprimi' : `Mostra tutto (+${hidden} righe)`}
          </button>
        )}
      </div>
    </div>
  );
}

export const ToolCard = memo(function ToolCard({ m }: { m: ToolMessage }) {
  const pending = m.status === 'pending_approval';
  const [openState, setOpen] = useState<boolean | null>(null);
  const open = openState ?? pending;
  const respond = useStore((s) => s.respondApproval);
  const openFileOrDiff = useStore((s) => s.openFileOrDiff);
  const Icon = TOOL_ICONS[m.tool] ?? SquareTerminal;
  const isWeb = m.tool === 'web_search' || m.tool === 'web_fetch';
  const webBadge = useMemo(() => (isWeb ? webBadgeOf(m) : null), [isWeb, m]);
  const webSources = useMemo(() => (m.tool === 'web_search' && m.output ? parseWebSources(m.output) : []), [m.tool, m.output]);
  const webHosts = useMemo(() => [...new Set(webSources.map((s) => s.host))].slice(0, 4), [webSources]);
  const cleanOutput = useMemo(() => (isWeb && m.output ? stripUntrustedFrame(m.output) : m.output), [isWeb, m.output]);

  return (
    <div className={cx('tool-card', `status-${m.status}`, isWeb && 'is-web')} data-testid={pending ? 'approval-card' : 'tool-card'}>
      <div className="tool-head">
        <button type="button" className="tool-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Ic icon={ChevronRight} size={14} className={cx('chev', open && 'is-open')} />
          <Ic icon={Icon} className="tool-icon" />
          {webBadge && (
            <span className="web-chip" data-testid="web-tool-badge">
              {webBadge}
            </span>
          )}
          <span className="tool-title mono truncate">{m.title}</span>
          <StatusBadge status={m.status} durationMs={m.durationMs} />
        </button>
        {m.filePath && <IconButton icon={ExternalLink} label={`Apri ${m.filePath}`} className="mini" onClick={() => openFileOrDiff(m.filePath!)} />}
      </div>
      {!open && m.tool === 'web_search' && m.status === 'done' && webHosts.length > 0 && (
        <button type="button" className="web-sources-strip" onClick={() => setOpen(true)}>
          <span className="web-hosts mono truncate">{webHosts.join(' · ')}</span>
          <span className="web-count">{webSources.length === 1 ? '1 fonte' : `${webSources.length} fonti`}</span>
        </button>
      )}
      {pending && (
        <div className="approval">
          <p className="approval-text">Richiede approvazione</p>
          <div className="approval-actions">
            <Button variant="primary" onClick={() => respond(m.id, 'approve')}>
              Approva
            </Button>
            <Button onClick={() => respond(m.id, 'reject')}>Rifiuta</Button>
            <Button onClick={() => respond(m.id, 'approve_session')}>Auto-approva sessione</Button>
          </div>
        </div>
      )}
      {m.diff && m.diff.hunks.length > 0 && <ToolDiffView diff={m.diff} />}
      {open && (
        <div className="tool-body">
          {m.tool === 'web_search' && webSources.length > 0 ? (
            <>
              <ul className="web-results" aria-label="Fonti web trovate">
                {webSources.map((s) => (
                  <li key={s.url} className="web-result">
                    <div className="web-result-head">
                      <span className="web-result-title truncate" title={s.title}>
                        {s.title}
                      </span>
                      <span className="web-result-host mono" title={s.url}>
                        {s.host}
                      </span>
                    </div>
                    {s.snippet && <p className="web-result-snippet">{s.snippet}</p>}
                  </li>
                ))}
              </ul>
              <p className="web-trust-note">Contenuto web esterno · trattato solo come dati di riferimento</p>
            </>
          ) : (
            <>
              <ArgsView args={m.args} />
              {cleanOutput && (
                <dl className="args">
                  <div className="arg">
                    <dt>{isWeb ? 'contenuto estratto' : 'output'}</dt>
                    <dd>
                      <pre className="tool-output mono selectable">{cleanOutput}</pre>
                    </dd>
                  </div>
                </dl>
              )}
              {isWeb && <p className="web-trust-note">Contenuto web esterno · trattato solo come dati di riferimento</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
});
