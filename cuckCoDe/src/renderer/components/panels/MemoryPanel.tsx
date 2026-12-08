import { BookmarkPlus, Brain, Folder, MessageSquare, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { MemoryCategory, MemoryScope, MemorySearchHit } from '../../../shared/types';
import { api } from '../../lib/api';
import { basename, formatRelative } from '../../lib/format';
import { activeProjectRoot, useStore } from '../../lib/store';
import { Button } from '../ui/Button';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  preference: 'Preferenza',
  decision: 'Decisione',
  architecture: 'Architettura',
  convention: 'Convenzione',
  fact: 'Fatto',
  fix: 'Fix',
};

const CATEGORIES: MemoryCategory[] = ['preference', 'decision', 'architecture', 'convention', 'fact', 'fix'];

export function MemoryPanel() {
  const memory = useStore((s) => s.memory);
  const projRoot = useStore((s) => activeProjectRoot(s));
  const syncMemory = useStore((s) => s.syncMemory);
  const addMemoryFact = useStore((s) => s.addMemoryFact);
  const deleteMemoryFact = useStore((s) => s.deleteMemoryFact);
  const openChat = useStore((s) => s.openChat);
  const toast = useStore((s) => s.toast);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MemorySearchHit[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [text, setText] = useState('');
  const [category, setCategory] = useState<MemoryCategory>('preference');
  const [scope, setScope] = useState<MemoryScope>('global');

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api.memory
        .search(q, projRoot)
        .then((r) => alive && setHits(r))
        .catch(() => alive && setHits([]));
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query, projRoot, memory?.updatedAt]);

  const onSync = async () => {
    setSyncing(true);
    try {
      await syncMemory();
      toast('success', 'Memoria sincronizzata con progetti, chat e Vault.');
    } finally {
      setSyncing(false);
    }
  };

  const onAdd = async (e: FormEvent) => {
    e.preventDefault();
    const clean = text.trim();
    if (!clean) return;
    await addMemoryFact({
      category,
      text: clean,
      scope: scope === 'project' && projRoot ? 'project' : 'global',
      projectRoot: scope === 'project' ? projRoot : null,
    });
    setText('');
    toast('success', 'Ricordo salvato in memoria.');
  };

  const facts = memory?.facts ?? [];
  const projects = memory?.projects ?? [];
  const chats = memory?.chats ?? [];

  return (
    <div className="vault-panel" data-testid="memory-panel">
      <section className="v-section">
        <div className="v-head">
          <div className="v-title-wrap">
            <Ic icon={Brain} size={15} className="tone-accent" />
            <h3 className="v-title">Memoria persistente</h3>
          </div>
          <Button variant="secondary" disabled={syncing} onClick={() => void onSync()}>
            <Ic icon={RefreshCw} size={13} />
            {syncing ? 'Sincronizzo…' : 'Sincronizza'}
          </Button>
        </div>
        <p className="v-meta mono">
          {projects.length} progetti · {chats.length} chat · {facts.length} ricordi
        </p>
        <p className="v-sub truncate" title={memory?.filePath}>
          JSON locale{memory?.vaultMirrorPath ? ` + mirror Vault (${memory.vaultMirrorPath})` : ''}
        </p>
      </section>

      <section className="v-section">
        <div className="v-search">
          <Ic icon={Search} size={13} className="v-search-ic" />
          <input
            type="search"
            className="v-search-in"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Cerca tra tutti i progetti, chat e ricordi…"
            aria-label="Cerca nella memoria"
          />
        </div>
        {query.trim() && (
          <ul className="v-list">
            {hits.length === 0 ? (
              <li className="v-empty">Nessun risultato in memoria.</li>
            ) : (
              hits.map((h) => (
                <li key={`${h.kind}-${h.id}`} className="v-row">
                  <div className="v-row-main">
                    <div className="v-row-head">
                      <span className="v-chip">{h.kind === 'fact' ? CATEGORY_LABEL[h.category ?? 'fact'] : h.kind === 'project' ? 'Progetto' : 'Chat'}</span>
                      <span className="v-row-title truncate" title={h.title}>
                        {h.title}
                      </span>
                    </div>
                    <p className="v-row-sub">{h.text}</p>
                  </div>
                  {h.kind === 'chat' && h.projectRoot && h.chatId && (
                    <Button variant="secondary" onClick={() => void openChat(h.projectRoot!, h.chatId!)}>
                      Apri
                    </Button>
                  )}
                </li>
              ))
            )}
          </ul>
        )}
      </section>

      <section className="v-section">
        <h4 className="v-sec-title">Salva un ricordo</h4>
        <form className="mem-form" onSubmit={(e) => void onAdd(e)}>
          <div className="mem-form-row">
            <select className="input mem-select" value={category} onChange={(e) => setCategory(e.target.value as MemoryCategory)} aria-label="Categoria ricordo">
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_LABEL[c]}
                </option>
              ))}
            </select>
            <select className="input mem-select" value={scope} onChange={(e) => setScope(e.target.value as MemoryScope)} aria-label="Ambito ricordo">
              <option value="global">Globale</option>
              {projRoot && <option value="project">Progetto ({basename(projRoot)})</option>}
            </select>
          </div>
          <div className="mem-form-row">
            <input
              type="text"
              className="input mem-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Es. Preferisco risposte brevi, usa sempre test reali…"
              aria-label="Testo ricordo"
            />
            <Button variant="primary" type="submit" disabled={!text.trim()}>
              <Ic icon={BookmarkPlus} size={13} />
              Salva
            </Button>
          </div>
        </form>
      </section>

      <section className="v-section">
        <h4 className="v-sec-title">Ricordi salvati ({facts.length})</h4>
        {facts.length === 0 ? (
          <p className="v-empty">Nessun ricordo ancora. Usa il form sopra, `/remember &lt;nota&gt;` in chat, oppure lascia che Qwen4 li salvi in automatico.</p>
        ) : (
          <ul className="v-list">
            {facts.slice(0, 30).map((f) => (
              <li key={f.id} className="v-row">
                <div className="v-row-main">
                  <div className="v-row-head">
                    <span className="v-chip">{CATEGORY_LABEL[f.category]}</span>
                    <span className="v-meta">
                      {f.scope === 'global' ? 'Globale' : basename(f.projectRoot ?? '')} · {formatRelative(f.updatedAt)}
                    </span>
                  </div>
                  <p className="v-row-sub">{f.text}</p>
                </div>
                <IconButton icon={Trash2} label="Elimina ricordo" className="mini" onClick={() => void deleteMemoryFact(f.id)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="v-section">
        <h4 className="v-sec-title">Progetti ({projects.length})</h4>
        {projects.length === 0 ? (
          <p className="v-empty">Nessun progetto indicizzato.</p>
        ) : (
          <ul className="v-list">
            {projects.slice(0, 15).map((p) => (
              <li key={p.root} className="v-row">
                <Ic icon={Folder} size={14} className="tone-accent" />
                <div className="v-row-main">
                  <div className="v-row-head">
                    <span className="v-row-title truncate" title={p.root}>
                      {p.name}
                    </span>
                    <span className="v-meta mono">{p.chatCount} chat</span>
                  </div>
                  {p.stack.length > 0 && <p className="v-meta mono truncate">{p.stack.join(' · ')}</p>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="v-section">
        <h4 className="v-sec-title">Chat recenti ({chats.length})</h4>
        {chats.length === 0 ? (
          <p className="v-empty">Nessuna chat salvata in memoria.</p>
        ) : (
          <ul className="v-list">
            {chats.slice(0, 15).map((c) => (
              <li key={`${c.projectRoot}-${c.chatId}`} className="v-row">
                <Ic icon={MessageSquare} size={13} className="v-meta" />
                <div className="v-row-main">
                  <div className="v-row-head">
                    <span className="v-row-title truncate" title={c.title}>
                      {c.title}
                    </span>
                    <span className="v-meta">{formatRelative(c.updatedAt)}</span>
                  </div>
                  <p className="v-row-sub truncate" title={c.summary}>
                    {c.projectName} · {c.summary}
                  </p>
                </div>
                <Button variant="secondary" onClick={() => void openChat(c.projectRoot, c.chatId)}>
                  Apri
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
