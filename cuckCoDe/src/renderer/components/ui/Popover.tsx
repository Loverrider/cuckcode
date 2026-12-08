import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../../lib/cx';

interface TriggerProps {
  open: boolean;
  toggle: () => void;
  'aria-haspopup': 'menu' | 'dialog';
  'aria-expanded': boolean;
}

interface Props {
  trigger: (p: TriggerProps) => ReactNode;
  children: (close: () => void) => ReactNode;
  placement?: 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end';
  className?: string;
  panelClassName?: string;
  /** 'menu' (default) = list of menuitems with arrow-key navigation; 'dialog' = free content (info popovers). */
  panelRole?: 'menu' | 'dialog';
  panelTestId?: string;
  panelLabel?: string;
  /** Position the panel with viewport coordinates (flips above when it would overflow): for triggers inside scrolling lists. */
  fixed?: boolean;
}

/** Dismiss on outside press and Escape (Escape is consumed so global shortcuts ignore it). */
export function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open, close, ref]);
}

export function Popover({ trigger, children, placement = 'bottom-start', className, panelClassName, panelRole = 'menu', panelTestId, panelLabel, fixed }: Props) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useDismiss(open, close, wrap);

  useLayoutEffect(() => {
    if (!open || !fixed) {
      setPos(null);
      return;
    }
    const w = wrap.current?.getBoundingClientRect();
    const panel = wrap.current?.querySelector<HTMLElement>('.pop-panel');
    if (!w || !panel) return;
    const ph = panel.offsetHeight;
    const pw = panel.offsetWidth;
    let top = w.bottom + 6;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, w.top - 6 - ph);
    const left = Math.max(8, Math.min(window.innerWidth - pw - 8, placement.endsWith('end') ? w.right - pw : w.left));
    setPos({ top, left });
  }, [open, fixed, placement]);

  useEffect(() => {
    if (!open || !fixed) return;
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open, fixed, close]);

  useEffect(() => {
    if (open) wrap.current?.querySelector<HTMLElement>('[role^="menuitem"][aria-checked="true"], [role^="menuitem"]')?.focus();
  }, [open, pos]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...(wrap.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
    items[next].focus();
  };

  return (
    <div ref={wrap} className={cx('pop', className)} onKeyDown={onKey}>
      {trigger({ open, toggle: () => setOpen((v) => !v), 'aria-haspopup': panelRole, 'aria-expanded': open })}
      {open && (
        <div
          className={cx('pop-panel', fixed ? 'pop-fixed' : `pop-${placement}`, panelClassName)}
          style={fixed ? { top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? 'visible' : 'hidden' } : undefined}
          role={panelRole}
          aria-label={panelLabel}
          data-testid={panelTestId}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}
