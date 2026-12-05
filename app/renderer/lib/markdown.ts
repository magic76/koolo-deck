// Minimal markdown renderer for msglog entries. Returns an HTML string
// — callers Splash it into the DOM via `{@html rendered}` after
// escaping. Deliberately NOT using marked.js / remark: 80 lines here
// avoids a 40 KB dep and doesn't try to cover edge cases agents never
// send.
//
// Supported: fenced code blocks, inline code, bullet lists, numbered
// lists, bold, italic. Anything else lands as literal text after
// escapeHtml. Code-block copy buttons are rendered as `<button>` tags;
// callers are expected to attach a delegated click handler on the
// message body root (see MsglogBody.svelte).

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]!));
}

// Inline: **bold**, *italic*, `code`. Escapes HTML first so raw content
// can't inject tags or script.
function renderInline(src: string): string {
  let s = escapeHtml(src);
  s = s.replace(/`([^`\n]+)`/g, '<code class="msglog-ic">$1</code>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  return s;
}

// Lists + paragraphs. Each line is either part of a list group or a
// paragraph; inline formatting applies on top.
function renderInlineBlocks(src: string): string {
  const out: string[] = [];
  const lines = src.split('\n');
  let para: string[] = [];
  let listType: 'ul' | 'ol' | null = null;
  let listItems: string[] = [];
  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p class="msglog-p">${renderInline(para.join('\n'))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!listItems.length) return;
    const tag = listType!;
    const items = listItems.map((i) => `<li>${renderInline(i)}</li>`).join('');
    out.push(`<${tag} class="msglog-list-${tag}">${items}</${tag}>`);
    listItems = [];
    listType = null;
  };
  for (const line of lines) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const num = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      if (listType !== 'ul') flushList();
      listType = 'ul';
      listItems.push(bullet[1]);
    } else if (num) {
      flushPara();
      if (listType !== 'ol') flushList();
      listType = 'ol';
      listItems.push(num[1]);
    } else if (line.trim() === '') {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return out.join('');
}

export function renderMarkdown(src: string): string {
  // Split off fenced code blocks first; they're the only multi-line
  // construct. The `data-code` attribute stashes the raw source so the
  // copy-button delegation handler can read it without DOM round-trips.
  const fenceRe = /```(\w*)\n([\s\S]*?)```/g;
  const out: string[] = [];
  let last = 0;
  for (const m of src.matchAll(fenceRe)) {
    if (m.index! > last) out.push(renderInlineBlocks(src.slice(last, m.index)));
    const lang = m[1] ? ` data-lang="${escapeHtml(m[1])}"` : '';
    const raw = escapeHtml(m[2]);
    const rawAttr = encodeURIComponent(m[2]);
    out.push(
      `<pre class="msglog-code"${lang}>` +
        `<code>${raw}</code>` +
        `<button type="button" class="msglog-code-copy" data-copy="${rawAttr}" title="Copy">⧉</button>` +
      `</pre>`,
    );
    last = m.index! + m[0].length;
  }
  if (last < src.length) out.push(renderInlineBlocks(src.slice(last)));
  return out.join('');
}

// Strip system-added framing so msglog shows only the author's content.
// Extracts the /tmp/crew-deck/msgs/<id>.md spill path if present so the
// caller can hang an inline "expand full" button off it.
export interface SanitizedContent {
  clean: string;
  spillPath: string | null;
  truncated: boolean;
}
export function sanitizeContent(raw: string): SanitizedContent {
  let clean = raw;
  let spillPath: string | null = null;
  let truncated = false;
  const openRe = /^📄\s*Large message from \S+\s*\(\d+\s*bytes\)\.\s*Preview:\s*\n+/;
  const closeRe = /\n+\[truncated[^\]]*?at\s+(\/tmp\/crew-deck\/msgs\/[^\s\]]+)\]\s*$/;
  if (openRe.test(clean)) { clean = clean.replace(openRe, ''); truncated = true; }
  const m = clean.match(closeRe);
  if (m) { spillPath = m[1]; clean = clean.replace(closeRe, ''); truncated = true; }
  clean = clean.replace(/^🚨\s*URGENT\s*🚨\s*/, '');
  return { clean, spillPath, truncated };
}
