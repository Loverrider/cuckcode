import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { displayNoteTitle } from './format';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }) {
      const language = (lang ?? '').trim().split(/\s+/)[0] ?? '';
      return (
        `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(language || 'testo')}</span>` +
        `<button type="button" class="copy-btn" data-copy="1">Copia</button></div>` +
        `<pre><code>${escapeHtml(text)}</code></pre></div>`
      );
    },
    // Raw HTML in model output is shown as text, never injected.
    html({ text }) {
      return escapeHtml(text);
    },
  },
  extensions: [
    {
      name: 'wikilink',
      level: 'inline',
      start(src: string) {
        return src.indexOf('[[');
      },
      tokenizer(src: string) {
        const m = /^\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/.exec(src);
        if (!m) return undefined;
        return { type: 'wikilink', raw: m[0], label: (m[2] ?? m[1]).trim() };
      },
      renderer(token) {
        const label = displayNoteTitle(String(token.label ?? ''));
        const raw = String(token.raw ?? '');
        return `<span class="wiki-ref" title="${escapeHtml(raw)}">${escapeHtml(label)}</span>`;
      },
    },
  ],
});

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node instanceof HTMLAnchorElement) {
    node.setAttribute('rel', 'noopener noreferrer');
    node.setAttribute('target', '_blank');
  }
});

/** Markdown -> sanitized HTML. Safe for dangerouslySetInnerHTML. */
export function renderMarkdown(source: string): string {
  const html = marked.parse(source, { async: false });
  return DOMPurify.sanitize(html, { ADD_ATTR: ['data-copy'] });
}
