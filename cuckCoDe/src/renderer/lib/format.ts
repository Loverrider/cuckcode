const SEP = /[\\/]+/;

export function basename(p: string): string {
  const parts = p.split(SEP).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function dirname(p: string): string {
  const parts = p.split(SEP).filter(Boolean);
  parts.pop();
  return parts.join('/');
}

/** "C:\Users\me\code\demo-app" -> "…\code\demo-app" */
export function shortPath(p: string, keep = 2): string {
  const parts = p.split(SEP).filter(Boolean);
  if (parts.length <= keep) return p;
  return '…\\' + parts.slice(-keep).join('\\');
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${Math.round(s % 60)} s`;
}

export function formatRelative(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'adesso';
  if (min < 60) return `${min} min fa`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h fa`;
  const d = Math.floor(h / 24);
  if (d === 1) return 'ieri';
  if (d < 30) return `${d} giorni fa`;
  return new Date(ts).toLocaleDateString('it-IT');
}

/** Short relative time for the sidebar: "ora", "5 min", "3 h", "2 g". */
export function formatRelativeShort(ts: number, now = Date.now()): string {
  const min = Math.floor(Math.max(0, now - ts) / 60000);
  if (min < 1) return 'ora';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h`;
  const d = Math.floor(h / 24);
  if (d < 60) return `${d} g`;
  return `${Math.floor(d / 30)} mesi`;
}

/** Case-insensitive path comparison that ignores separator style and a trailing slash (Windows). */
export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** Bytes -> GB with one decimal and it-IT separator (e.g. "1,4"). */
export function bytesToGb(bytes: number): string {
  return (bytes / 1024 ** 3).toLocaleString('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function mibToGb(mib: number): string {
  return (mib / 1024).toFixed(1);
}

export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** Strips leading decorative emoji(s) for clean aligned display; never alters the inserted [[title]]. */
export function displayNoteTitle(title: string): string {
  const stripped = title.replace(/^(?:[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]+\s*)+/u, '').trim();
  return stripped || title.trim();
}
