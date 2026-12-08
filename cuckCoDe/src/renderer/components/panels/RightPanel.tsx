import { useCallback, type KeyboardEvent, type PointerEvent } from 'react';
import { useStore, type PanelTab } from '../../lib/store';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ChangesPanel } from './ChangesPanel';
import { EditorPanel } from './EditorPanel';
import { MemoryPanel } from './MemoryPanel';
import { VaultPanel } from './VaultPanel';

export function PanelResizer() {
  const width = useStore((s) => s.panelWidth);
  const setWidth = useStore((s) => s.setPanelWidth);

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    setWidth(window.innerWidth - e.clientX);
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setWidth(window.innerWidth - e.clientX, true);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') setWidth(width + 24, true);
    else if (e.key === 'ArrowRight') setWidth(width - 24, true);
    else return;
    e.preventDefault();
  };

  return (
    <div
      className="resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Ridimensiona pannello"
      aria-valuemin={360}
      aria-valuemax={760}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onKeyDown={onKey}
    />
  );
}

export function RightPanel() {
  const tab = useStore((s) => s.panelTab);
  const setTab = useStore((s) => s.setPanelTab);
  const count = useStore((s) => s.git?.files.length ?? 0);
  const pendingLessons = useStore((s) => s.lessons.filter((l) => !l.savedPath).length);
  const factCount = useStore((s) => s.memory?.facts.length ?? 0);

  const panel = useCallback(
    (id: PanelTab, node: React.ReactNode) => (
      <div role="tabpanel" id={`ptab-panel-${id}`} aria-labelledby={`ptab-${id}`} hidden={tab !== id} className="panel-body">
        {node}
      </div>
    ),
    [tab],
  );

  return (
    <aside className="right-panel" data-testid="right-panel" aria-label="Pannello destro">
      <PanelResizer />
      <div className="panel-tabs">
        <SegmentedControl<PanelTab>
          kind="tabs"
          fill
          idPrefix="ptab"
          ariaLabel="Sezioni del pannello"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'changes', label: 'Modifiche', testId: 'panel-tab-changes', badge: count > 0 ? count : undefined, title: 'Modifiche (Ctrl+1)' },
            { value: 'editor', label: 'Editor', testId: 'panel-tab-editor', title: 'Editor (Ctrl+2)' },
            { value: 'vault', label: 'Vault', testId: 'panel-tab-vault', badge: pendingLessons > 0 ? pendingLessons : undefined, title: 'Vault Brain (Ctrl+3)' },
            { value: 'memory', label: 'Memoria', testId: 'panel-tab-memory', badge: factCount > 0 ? factCount : undefined, title: 'Memoria persistente (Ctrl+4)' },
          ]}
        />
      </div>
      {panel('changes', <ChangesPanel active={tab === 'changes'} />)}
      {panel('editor', <EditorPanel active={tab === 'editor'} />)}
      {panel('vault', <VaultPanel />)}
      {panel('memory', <MemoryPanel />)}
    </aside>
  );
}
