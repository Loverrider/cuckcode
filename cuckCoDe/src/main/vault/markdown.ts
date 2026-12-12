// Markdown / Obsidian parsing helpers (pure): frontmatter subset, sections, tags, wikilinks, checkboxes, canvas.

export type FrontmatterValue = string | string[];
export type Frontmatter = Record<string, FrontmatterValue>;

export interface ParsedFrontmatter {
  data: Frontmatter;
  /** Text after the closing `---`. */
  body: string;
  /** 1-based line number (in the original text) of the first body line. */
  bodyStartLine: number;
}

function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/** Splits an inline list body `a, "b, c", d` on commas outside quotes. */
function splitInline(body: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (const c of body) {
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map(unquote).filter((s) => s !== '');
}

/** Minimal YAML frontmatter: scalar keys, inline `[a, b]` lists, indented `- item` lists, `|`/`>` block scalars. */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = src.split('\n');
  if ((lines[0] ?? '').replace(/\r$/, '').trim() !== '---') return { data: {}, body: src, bodyStartLine: 1 };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, '').trimEnd();
    if (l === '---' || l === '...') {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, body: src, bodyStartLine: 1 };
  const data: Frontmatter = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (/^\s*(#|$)/.test(line)) continue;
    const m = /^([^\s:#-][^:]*?)\s*:(?:\s+(.*))?$/.exec(line);
    if (!m || /^\s/.test(line)) continue;
    const key = m[1].trim();
    const rest = (m[2] ?? '').trim();
    if (rest.startsWith('[') && rest.endsWith(']')) {
      data[key] = splitInline(rest.slice(1, -1));
    } else if (rest === '' || rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const items: string[] = [];
      const block: string[] = [];
      let j = i + 1;
      for (; j < end; j++) {
        const nl = lines[j].replace(/\r$/, '');
        if (nl.trim() === '') {
          block.push('');
          continue;
        }
        if (!/^\s/.test(nl) && !/^-\s/.test(nl)) break;
        const li = /^\s*-\s+(.*)$/.exec(nl);
        if (li) items.push(unquote(li[1]));
        else block.push(nl.trim());
      }
      if (rest === '' && items.length > 0) data[key] = items;
      else if (rest === '' && block.filter(Boolean).length === 0) data[key] = '';
      else data[key] = block.join(rest.startsWith('>') ? ' ' : '\n').trim();
      i = j - 1;
    } else {
      data[key] = unquote(rest);
    }
  }
  return { data, body: lines.slice(end + 1).join('\n'), bodyStartLine: end + 2 };
}

export function fmList(data: Frontmatter, key: string): string[] {
  const v = data[key];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) return v.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

export function fmString(data: Frontmatter, key: string): string {
  const v = data[key];
  return typeof v === 'string' ? v : Array.isArray(v) ? v.join(', ') : '';
}

/** Notes written by the model and never verified (`type: proposal` or `fonte: modello`): never treated as verified knowledge. */
export function isModelProposal(data: Frontmatter): boolean {
  return fmString(data, 'type').trim().toLowerCase() === 'proposal' || fmString(data, 'fonte').trim().toLowerCase() === 'modello';
}

// ---------------------------------------------------------------- sections
export interface RawSection {
  heading: string | null;
  level: number;
  /** 1-based line (in the original file) of the heading, or of the first body line for the preamble. */
  startLine: number;
  /** Section text including its heading line. */
  text: string;
}

const FENCE_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/** Splits markdown into sections at `#`, `##`, `###` headings (outside code fences). */
export function splitSections(body: string, firstLine = 1): RawSection[] {
  const lines = body.split('\n');
  const sections: RawSection[] = [];
  let cur: { heading: string | null; level: number; startLine: number; lines: string[] } = {
    heading: null,
    level: 0,
    startLine: firstLine,
    lines: [],
  };
  let fence: string | null = null;
  const flush = () => {
    const text = cur.lines.join('\n').replace(/\s+$/, '');
    if (cur.heading !== null || text.trim() !== '') sections.push({ heading: cur.heading, level: cur.level, startLine: cur.startLine, text });
  };
  lines.forEach((raw, idx) => {
    const line = raw.replace(/\r$/, '');
    const f = FENCE_RE.exec(line);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1] === fence) fence = null;
    }
    const h = fence === null && !f ? HEADING_RE.exec(line) : null;
    if (h) {
      flush();
      cur = { heading: h[2].trim(), level: h[1].length, startLine: firstLine + idx, lines: [line] };
    } else cur.lines.push(line);
  });
  flush();
  return sections;
}

// ---------------------------------------------------------------- tags, links, checkboxes
export function stripCode(text: string): string {
  return text.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '');
}

export function extractTags(text: string): string[] {
  const set = new Set<string>();
  const re = /(?:^|[\s(,;])#([A-Za-z][\w/\-]*)/g;
  const clean = stripCode(text);
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) set.add(m[1].toLowerCase());
  return [...set];
}

export interface WikiLink {
  /** Target as typed (no heading / alias / extension handling applied). */
  target: string;
  heading: string | null;
  alias: string | null;
  embed: boolean;
}

/** `[[Note]]`, `[[Note|alias]]`, `[[Note#Section]]`, `[[Note#Section|alias]]`, `![[embed]]`. */
export function extractWikilinks(text: string): WikiLink[] {
  const out: WikiLink[] = [];
  const re = /(!?)\[\[([^\]\n]+?)\]\]/g;
  const clean = stripCode(text);
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    let inner = m[2];
    let alias: string | null = null;
    const pipe = inner.indexOf('|');
    if (pipe >= 0) {
      alias = inner.slice(pipe + 1).trim() || null;
      inner = inner.slice(0, pipe);
    }
    let heading: string | null = null;
    const hash = inner.indexOf('#');
    if (hash >= 0) {
      heading = inner.slice(hash + 1).trim() || null;
      inner = inner.slice(0, hash);
    }
    const target = inner.trim();
    if (!target && !heading) continue;
    out.push({ target, heading, alias, embed: m[1] === '!' });
  }
  return out;
}

export interface Checkbox {
  /** 1-based line in the file. */
  line: number;
  checked: boolean;
  text: string;
  /** The exact original line (without trailing CR). */
  raw: string;
}

const CHECKBOX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\]\s+(.*)$/;

export function extractCheckboxes(text: string, firstLine = 1): Checkbox[] {
  const out: Checkbox[] = [];
  let fence: string | null = null;
  text.split('\n').forEach((raw, idx) => {
    const line = raw.replace(/\r$/, '');
    const f = FENCE_RE.exec(line);
    if (f) {
      if (fence === null) fence = f[1];
      else if (f[1] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = CHECKBOX_RE.exec(line);
    if (m) out.push({ line: firstLine + idx, checked: m[2] !== ' ', text: m[3].trim(), raw: line });
  });
  return out;
}

// ---------------------------------------------------------------- canvas
export interface CanvasContent {
  /** `text` nodes' markdown, in node order. */
  texts: string[];
  /** `file` nodes' paths (vault-relative). */
  files: string[];
}

export function parseCanvas(json: string): CanvasContent {
  const out: CanvasContent = { texts: [], files: [] };
  try {
    const data = JSON.parse(json) as { nodes?: Array<{ type?: string; text?: unknown; file?: unknown }> };
    for (const n of Array.isArray(data.nodes) ? data.nodes : []) {
      if (!n || typeof n !== 'object') continue;
      if (n.type === 'text' && typeof n.text === 'string') out.texts.push(n.text);
      else if (n.type === 'file' && typeof n.file === 'string') out.files.push(n.file);
    }
  } catch {
    /* invalid canvas: no content */
  }
  return out;
}

/** Markdown equivalent of a canvas: text nodes joined, file nodes as wikilinks. */
export function canvasToMarkdown(c: CanvasContent): string {
  const parts = [...c.texts];
  for (const f of c.files) parts.push(`[[${f.replace(/\.(md|canvas)$/i, '')}]]`);
  return parts.join('\n\n');
}

export function firstHeading(body: string): string | null {
  for (const s of splitSections(body)) if (s.heading && s.level === 1) return s.heading;
  return null;
}
