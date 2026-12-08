import type { ButtonHTMLAttributes, Ref } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cx } from '../../lib/cx';
import { Ic } from './Ic';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: LucideIcon;
  /** Accessible name + tooltip. */
  label: string;
  active?: boolean;
  tone?: 'default' | 'danger';
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({ icon, label, active, tone = 'default', className, ref, ...rest }: Props) {
  return (
    <button
      ref={ref}
      type="button"
      className={cx('icon-btn', active && 'is-active', tone === 'danger' && 'is-danger', className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Ic icon={icon} />
    </button>
  );
}
