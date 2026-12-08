import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../../lib/cx';

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  testId?: string;
  title?: string;
  badge?: ReactNode;
  /** Plain-text name when label is not a string. */
  ariaLabel?: string;
}

interface Props<T extends string> {
  options: SegmentOption<T>[];
  value: T;
  onChange: (v: T) => void;
  ariaLabel: string;
  /** 'tabs' -> tablist/tab, 'radio' -> radiogroup/radio. */
  kind?: 'tabs' | 'radio';
  size?: 'sm' | 'md';
  fill?: boolean;
  testId?: string;
  idPrefix?: string;
}

export function SegmentedControl<T extends string>({ options, value, onChange, ariaLabel, kind = 'radio', size = 'md', fill, testId, idPrefix }: Props<T>) {
  const ref = useRef<HTMLDivElement>(null);
  const tabs = kind === 'tabs';

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const idx = options.findIndex((o) => o.value === value);
    const next = options[(idx + dir + options.length) % options.length];
    onChange(next.value);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus());
  };

  return (
    <div
      ref={ref}
      className={cx('segmented', `seg-${size}`, fill && 'seg-fill')}
      role={tabs ? 'tablist' : 'radiogroup'}
      aria-label={ariaLabel}
      data-testid={testId}
      onKeyDown={onKey}
    >
      {options.map((o) => {
        const selected = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            id={idPrefix ? `${idPrefix}-${o.value}` : undefined}
            role={tabs ? 'tab' : 'radio'}
            aria-selected={tabs ? selected : undefined}
            aria-checked={tabs ? undefined : selected}
            aria-label={o.ariaLabel}
            aria-controls={tabs && idPrefix ? `${idPrefix}-panel-${o.value}` : undefined}
            tabIndex={selected ? 0 : -1}
            title={o.title}
            data-testid={o.testId}
            className={cx('seg-item', selected && 'is-selected')}
            onClick={() => onChange(o.value)}
          >
            {o.label}
            {o.badge != null && <span className="seg-badge">{o.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}
