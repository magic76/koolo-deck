// Minimal SGR → HTML renderer. Not a full terminal emulator — covers
// the standard 8 foreground colours + bright variants + reset, which
// handles everything `prlist` / `tput`-style shell output uses. Anything
// more exotic (256-colour, RGB, bg colour, bold/underline) passes
// through untouched. Extracted from the vanilla user-pages.ts so the
// Svelte My Pages island and any future shell-output island can share.
//
// Also linkifies bare http(s) URLs so PR links in shell output are
// clickable — used to matter for prlist_view's view-only flow.

const ANSI_FG: Record<string, string> = {
  '30': '#4a4a4a', '31': '#e06c75', '32': '#98c379', '33': '#d19a66',
  '34': '#61afef', '35': '#c678dd', '36': '#56b6c2', '37': '#abb2bf',
  '90': '#6b6b6b', '91': '#e88a91', '92': '#a8d487', '93': '#e0b06e',
  '94': '#7fbfef', '95': '#d394e3', '96': '#6fc2cc', '97': '#d0d0d0',
};

function escHtml(s: string): string {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

export function ansiToHtml(text: string): string {
  // Strip or render SGR `ESC [ ... m` only. Escape HTML first so emitted
  // colour spans don't get swallowed by accidental `<` / `&` in output.
  const out: string[] = [];
  let currentColor: string | null = null;
  const ansiRe = /\x1b\[([0-9;]*)m/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = ansiRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      const seg = escHtml(text.slice(lastIdx, m.index));
      out.push(currentColor ? `<span style="color:${currentColor}">${seg}</span>` : seg);
    }
    const codes = m[1].split(';').filter(Boolean);
    // `\x1b[m` and `\x1b[0m` both reset.
    if (codes.length === 0 || codes.includes('0')) {
      currentColor = null;
    } else {
      for (const c of codes) {
        if (ANSI_FG[c]) currentColor = ANSI_FG[c];
      }
    }
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < text.length) {
    const seg = escHtml(text.slice(lastIdx));
    out.push(currentColor ? `<span style="color:${currentColor}">${seg}</span>` : seg);
  }
  // Linkify http(s) URLs — operates on the escaped segments so it won't
  // match attribute values in the colour spans we just emitted.
  return out.join('').replace(
    /https?:\/\/[^\s<)"]+/g,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`,
  );
}
