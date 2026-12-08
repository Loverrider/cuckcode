import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';

interface Props {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
  title?: string;
  testId?: string;
  disabled?: boolean;
}

export function Switch({ checked, onChange, children, title, testId, disabled }: Props) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={cx('switch', checked && 'is-on')}
      title={title}
      disabled={disabled}
      data-testid={testId}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      <span className="switch-label">{children}</span>
    </button>
  );
}
