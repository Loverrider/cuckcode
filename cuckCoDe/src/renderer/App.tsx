import { useEffect } from 'react';
import { Toolbar } from './components/Toolbar';
import { Drawer } from './components/Drawer';
import { Sidebar } from './components/sidebar/Sidebar';
import { ChatView } from './components/chat/ChatView';
import { RightPanel } from './components/panels/RightPanel';
import { DialogHost } from './components/Dialogs';
import { ConfirmDialog } from './components/ui/ConfirmDialog';
import { ToastHost } from './components/ui/Toast';
import { startApp, useStore, type PanelTab } from './lib/store';

const TABS: PanelTab[] = ['changes', 'editor', 'vault', 'memory'];

function useTheme() {
  const theme = useStore((s) => s.settings?.theme ?? 'system');
  const setResolved = useStore((s) => s.setResolvedTheme);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const resolved = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme;
      document.documentElement.dataset.theme = resolved;
      setResolved(resolved);
    };
    apply();
    if (theme !== 'system') return;
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme, setResolved]);
}

/** A file dropped outside a drop target would make Electron navigate to it. */
function useBlockStrayDrops() {
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => {
      window.removeEventListener('dragover', stop);
      window.removeEventListener('drop', stop);
    };
  }, []);
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const st = useStore.getState();
      if (e.key === 'Escape') {
        if (st.agent.running && !st.dialog && !st.confirm) {
          e.preventDefault();
          st.stopAgent();
        }
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (e.altKey) {
        if (e.code === 'KeyB') st.toggleRight();
        else return;
      } else if (k === 'b') st.toggleSidebar();
      else if (k === 'j') st.toggleDrawer();
      else if (k >= '1' && k <= '4') st.setPanelTab(TABS[Number(k) - 1]);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export function App() {
  useEffect(() => startApp(), []);
  useTheme();
  useShortcuts();
  useBlockStrayDrops();
  const sidebarVisible = useStore((s) => s.sidebarVisible);
  const rightVisible = useStore((s) => s.rightVisible);
  const panelWidth = useStore((s) => s.panelWidth);

  const outer = sidebarVisible ? 'var(--sidebar-w) minmax(0, 1fr)' : 'minmax(0, 1fr)';
  const inner = rightVisible ? 'minmax(420px, 1fr) var(--panel-w)' : 'minmax(0, 1fr)';

  return (
    <div className="app" style={{ ['--panel-w' as string]: `${panelWidth}px` }}>
      <Toolbar />
      <div className="workspace" style={{ gridTemplateColumns: outer }}>
        {sidebarVisible && <Sidebar />}
        <div className="stage">
          <div className="stage-top" style={{ gridTemplateColumns: inner }}>
            <ChatView />
            {rightVisible && <RightPanel />}
          </div>
          <Drawer />
        </div>
      </div>
      <DialogHost />
      <ConfirmDialog />
      <ToastHost />
    </div>
  );
}
