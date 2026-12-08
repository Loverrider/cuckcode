import { X } from 'lucide-react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { DRAWER_MIN, drawerMaxHeight, useStore, type DrawerTab } from '../lib/store';
import { LogPanel } from './panels/LogPanel';
import { TerminalPanel } from './panels/TerminalPanel';
import { IconButton } from './ui/IconButton';
import { SegmentedControl } from './ui/SegmentedControl';

function DrawerResizer() {
  const height = useStore((s) => s.drawerHeight);
  const setHeight = useStore((s) => s.setDrawerHeight);

  // The drawer is anchored to the bottom edge of the window, so its height is the distance from the pointer.
  const fromPointer = (e: PointerEvent<HTMLDivElement>) => window.innerHeight - e.clientY;
  const onDown = (e: PointerEvent<HTMLDivElement>) => e.currentTarget.setPointerCapture(e.pointerId);
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) setHeight(fromPointer(e));
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setHeight(fromPointer(e), true);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowUp') setHeight(height + 24, true);
    else if (e.key === 'ArrowDown') setHeight(height - 24, true);
    else return;
    e.preventDefault();
  };

  return (
    <div
      className="drawer-resizer"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Ridimensiona terminale"
      aria-valuemin={DRAWER_MIN}
      aria-valuemax={drawerMaxHeight()}
      aria-valuenow={height}
      tabIndex={0}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onKeyDown={onKey}
    />
  );
}

/** Bottom drawer under center + right columns. Terminal and Log stay mounted while closed. */
export function Drawer() {
  const open = useStore((s) => s.drawerOpen);
  const tab = useStore((s) => s.drawerTab);
  const height = useStore((s) => s.drawerHeight);
  const setTab = useStore((s) => s.setDrawerTab);
  const toggle = useStore((s) => s.toggleDrawer);

  return (
    <section className="drawer" data-testid="drawer" aria-label="Terminale e log" hidden={!open} style={{ ['--drawer-h' as string]: `${height}px` }}>
      <DrawerResizer />
      <div className="drawer-bar">
        <SegmentedControl<DrawerTab>
          kind="tabs"
          size="sm"
          idPrefix="dtab"
          ariaLabel="Sezioni del cassetto"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'terminal', label: 'Terminale', testId: 'drawer-tab-terminal', title: 'Terminale' },
            { value: 'logs', label: 'Log', testId: 'drawer-tab-logs', title: 'Log del server' },
          ]}
        />
        <span className="toolbar-fill" />
        <IconButton icon={X} label="Chiudi cassetto (Ctrl+J)" className="mini" onClick={toggle} />
      </div>
      <div role="tabpanel" id="dtab-panel-terminal" aria-labelledby="dtab-terminal" hidden={tab !== 'terminal'} className="drawer-body">
        <TerminalPanel active={open && tab === 'terminal'} />
      </div>
      <div role="tabpanel" id="dtab-panel-logs" aria-labelledby="dtab-logs" hidden={tab !== 'logs'} className="drawer-body">
        <LogPanel active={open && tab === 'logs'} />
      </div>
    </section>
  );
}
