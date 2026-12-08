import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { bracketMatching, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from '@codemirror/view';
import { PanelLeft, Save, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { cleanError } from '../../lib/errors';
import { basename } from '../../lib/format';
import { useStore } from '../../lib/store';
import { cx } from '../../lib/cx';
import { Ic } from '../ui/Ic';
import { IconButton } from '../ui/IconButton';
import { FileTree } from './FileTree';
import { editorTheme } from './cm-theme';

interface OpenFile {
  path: string;
  dirty: boolean;
  /** No editable content (binary file). */
  readonly: boolean;
  note?: string;
}

function languageFor(path: string): Extension {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return javascript({ jsx: true });
    case 'json':
      return json();
    case 'css':
      return css();
    case 'html':
    case 'htm':
      return html();
    case 'md':
    case 'markdown':
      return markdown();
    case 'py':
      return python();
    default:
      return [];
  }
}

// ------------------------------------------------------------------ editor
export function EditorPanel({ active }: { active: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const states = useRef(new Map<string, EditorState>());
  const activeRef = useRef<string | null>(null);
  const [theme] = useState(() => new Compartment());
  const resolved = useStore((s) => s.resolvedTheme);
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  const openRequest = useStore((s) => s.openRequest);
  const toast = useStore((s) => s.toast);
  const askConfirm = useStore((s) => s.askConfirm);
  const [files, setFiles] = useState<OpenFile[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [treeOpen, setTreeOpen] = useState(true);
  const setActiveFile = useStore((s) => s.setActiveFile);
  const filesRef = useRef(files);
  filesRef.current = files;

  useEffect(() => setActiveFile(activePath), [activePath, setActiveFile]);

  const save = useCallback(async () => {
    const view = viewRef.current;
    const path = activeRef.current;
    if (!view || !path) return;
    try {
      await api.workspace.writeFile(path, view.state.doc.toString());
      setFiles((prev) => prev.map((f) => (f.path === path ? { ...f, dirty: false } : f)));
      toast('success', `${basename(path)} salvato.`);
    } catch (e) {
      toast('error', cleanError(e));
    }
  }, [toast]);

  const extensionsFor = useCallback(
    (path: string): Extension[] => [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      EditorState.tabSize.of(2),
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => (void save(), true) },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...completionKeymap,
      ]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          const p = activeRef.current;
          setFiles((prev) => prev.map((f) => (f.path === p && !f.dirty ? { ...f, dirty: true } : f)));
        }
      }),
      languageFor(path),
      theme.of(editorTheme(resolvedRef.current === 'dark')),
    ],
    [save, theme],
  );

  // create the view once
  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({ parent: host.current, state: EditorState.create({ doc: '' }) });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // theme switch via Compartment
  useEffect(() => {
    viewRef.current?.dispatch({ effects: theme.reconfigure(editorTheme(resolved === 'dark')) });
  }, [resolved, theme]);

  useEffect(() => {
    if (active) viewRef.current?.requestMeasure();
  }, [active, activePath]);

  const activate = useCallback(
    (path: string) => {
      const view = viewRef.current;
      if (!view) return;
      if (activeRef.current && activeRef.current !== path) states.current.set(activeRef.current, view.state);
      const st = states.current.get(path);
      if (st) {
        view.setState(st);
        view.dispatch({ effects: theme.reconfigure(editorTheme(resolvedRef.current === 'dark')) });
      }
      activeRef.current = path;
      setActivePath(path);
    },
    [theme],
  );

  const openPath = useCallback(
    async (path: string) => {
      if (filesRef.current.some((f) => f.path === path)) {
        activate(path);
        return;
      }
      try {
        const file = await api.workspace.readFile(path);
        const view = viewRef.current;
        if (!view) return;
        if (file.binary) {
          setFiles((prev) => [...prev, { path, dirty: false, readonly: true, note: 'File binario: non modificabile qui.' }]);
          states.current.set(path, EditorState.create({ doc: '', extensions: [EditorState.readOnly.of(true)] }));
        } else {
          const st = EditorState.create({ doc: file.content, extensions: extensionsFor(path) });
          states.current.set(path, st);
          setFiles((prev) => [...prev, { path, dirty: false, readonly: false, note: file.truncated ? 'File troncato ai primi 2 MB.' : undefined }]);
        }
        activate(path);
      } catch (e) {
        toast('error', cleanError(e));
      }
    },
    [activate, extensionsFor, toast],
  );

  useEffect(() => {
    if (openRequest) void openPath(openRequest.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);

  const closeTab = (path: string) => {
    const doClose = () => {
      states.current.delete(path);
      const rest = filesRef.current.filter((f) => f.path !== path);
      setFiles(rest);
      if (activeRef.current === path) {
        const idx = filesRef.current.findIndex((f) => f.path === path);
        const next = rest[Math.min(idx, rest.length - 1)];
        activeRef.current = null;
        if (next) activate(next.path);
        else setActivePath(null);
      }
    };
    const f = filesRef.current.find((x) => x.path === path);
    if (f?.dirty) {
      askConfirm({ title: `Chiudere ${basename(path)}?`, message: 'Le modifiche non salvate andranno perse.', confirmLabel: 'Chiudi senza salvare', destructive: true, onConfirm: doClose });
    } else doClose();
  };

  const current = files.find((f) => f.path === activePath) ?? null;

  return (
    <div className="editor-panel">
      <div className="editor-bar">
        <IconButton icon={PanelLeft} label={treeOpen ? 'Nascondi albero file' : 'Mostra albero file'} className="mini" active={treeOpen} aria-pressed={treeOpen} onClick={() => setTreeOpen((v) => !v)} />
        <div className="editor-tabs" role="tablist" aria-label="File aperti">
          {files.map((f) => (
            <div key={f.path} className={cx('editor-tab', f.path === activePath && 'is-active')}>
              <button type="button" role="tab" aria-selected={f.path === activePath} className="editor-tab-main" title={f.path} onClick={() => activate(f.path)}>
                <span className="truncate">{basename(f.path)}</span>
                {f.dirty && <span className="dirty-dot" role="img" aria-label="modificato" />}
              </button>
              <button type="button" className="editor-tab-close" aria-label={`Chiudi ${basename(f.path)}`} onClick={() => closeTab(f.path)}>
                <Ic icon={X} size={12} />
              </button>
            </div>
          ))}
        </div>
        <IconButton icon={Save} label="Salva (Ctrl+S)" className="mini" disabled={!current?.dirty} onClick={() => void save()} />
      </div>
      <div className="editor-main">
        {treeOpen && <FileTree />}
        <div className="editor-surface">
          <div ref={host} className="cm-host" style={{ display: current && !current.readonly ? 'block' : 'none' }} />
          {(!current || current.readonly) && <div className="empty-note editor-empty">{current?.note ?? 'Scegli un file dall’albero per modificarlo.'}</div>}
          {current?.note && !current.readonly && <div className="editor-note">{current.note}</div>}
        </div>
      </div>
    </div>
  );
}
