import { Fragment, useMemo, useRef } from 'react';
import type { DiffHunk, DiffLine, DiffViewMode, FileDiff } from '../../../shared/types';
import { cx } from '../../lib/cx';

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pairs consecutive del/add runs inside a hunk for the side-by-side view. */
function pairHunk(h: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of h.lines) {
    if (l.type === 'del') dels.push(l);
    else if (l.type === 'add') adds.push(l);
    else {
      flush();
      rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

const SIGN = { add: '+', del: '−', context: ' ' } as const;

/** Inline (unified) rows; `limit` caps the number of diff lines shown (used by the compact tool-card diff). */
export function InlineRows({ hunks, limit = Infinity }: { hunks: DiffHunk[]; limit?: number }) {
  let left = limit;
  return (
    <div className="diff-inline">
      {hunks.map((h, i) => {
        if (left <= 0) return null;
        const lines = h.lines.slice(0, left);
        left -= lines.length;
        return (
          <Fragment key={i}>
            <div className="diff-hunk">{h.header}</div>
            {lines.map((l, j) => (
              <div key={j} className={cx('diff-row', `row-${l.type}`)}>
                <span className="ln">{l.oldNo ?? ''}</span>
                <span className="ln">{l.newNo ?? ''}</span>
                <span className="code">
                  <span className="sign" aria-hidden="true">{SIGN[l.type]}</span>
                  {l.text}
                </span>
              </div>
            ))}
          </Fragment>
        );
      })}
    </div>
  );
}

function InlineView({ hunks }: { hunks: DiffHunk[] }) {
  return (
    <div className="diff-scroll diff-both">
      <InlineRows hunks={hunks} />
    </div>
  );
}

function Side({ rows, side }: { rows: Array<SplitRow | { hunk: string }>; side: 'left' | 'right' }) {
  return (
    <div className="diff-side-inner">
      {rows.map((r, i) => {
        if ('hunk' in r) return <div key={i} className="diff-hunk">{side === 'left' ? r.hunk : ' '}</div>;
        const l = side === 'left' ? r.left : r.right;
        if (!l) return <div key={i} className="diff-row row-empty"><span className="ln" /><span className="code" /></div>;
        return (
          <div key={i} className={cx('diff-row', `row-${l.type}`)}>
            <span className="ln">{(side === 'left' ? l.oldNo : l.newNo) ?? ''}</span>
            <span className="code">
              <span className="sign" aria-hidden="true">{SIGN[l.type]}</span>
              {l.text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function SplitView({ hunks }: { hunks: DiffHunk[] }) {
  const rows = useMemo(() => hunks.flatMap((h) => [{ hunk: h.header }, ...pairHunk(h)]), [hunks]);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const syncing = useRef(false);

  // Keep vertical scroll aligned between the two halves (rows have fixed height).
  const sync = (from: 'left' | 'right') => () => {
    if (syncing.current) {
      syncing.current = false;
      return;
    }
    const a = from === 'left' ? left.current : right.current;
    const b = from === 'left' ? right.current : left.current;
    if (a && b && b.scrollTop !== a.scrollTop) {
      syncing.current = true;
      b.scrollTop = a.scrollTop;
    }
  };

  return (
    <div className="diff-split">
      <div className="diff-side" ref={left} onScroll={sync('left')} aria-label="Prima">
        <Side rows={rows} side="left" />
      </div>
      <div className="diff-side" ref={right} onScroll={sync('right')} aria-label="Dopo">
        <Side rows={rows} side="right" />
      </div>
    </div>
  );
}

export function DiffView({ diff, mode }: { diff: FileDiff; mode: DiffViewMode }) {
  if (diff.binary) return <div className="empty-note">File binario: nessuna anteprima delle differenze.</div>;
  if (diff.tooLarge) return <div className="empty-note">Diff troppo grande per essere mostrato qui (oltre 400 KB).</div>;
  if (!diff.hunks.length) return <div className="empty-note">Nessuna differenza di contenuto da mostrare.</div>;
  return <div className="diff-body" data-testid="diff-view">{mode === 'split' ? <SplitView hunks={diff.hunks} /> : <InlineView hunks={diff.hunks} />}</div>;
}
