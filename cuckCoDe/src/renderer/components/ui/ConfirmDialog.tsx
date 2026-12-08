import { useState } from 'react';
import { useStore } from '../../lib/store';
import { cleanError } from '../../lib/errors';
import { Button } from './Button';
import { Sheet } from './Sheet';

export function ConfirmDialog() {
  const req = useStore((s) => s.confirm);
  const close = useStore((s) => s.closeConfirm);
  const toast = useStore((s) => s.toast);
  const [busy, setBusy] = useState(false);
  if (!req) return null;

  const run = async () => {
    setBusy(true);
    try {
      await req.onConfirm();
    } catch (e) {
      toast('error', cleanError(e));
    } finally {
      setBusy(false);
      close();
    }
  };

  return (
    <Sheet
      title={req.title}
      onClose={close}
      width={380}
      footer={
        <>
          <Button onClick={close} data-autofocus>
            Annulla
          </Button>
          <Button variant={req.destructive ? 'danger' : 'primary'} onClick={run} disabled={busy}>
            {req.confirmLabel}
          </Button>
        </>
      }
    >
      <p className="sheet-text">{req.message}</p>
    </Sheet>
  );
}
