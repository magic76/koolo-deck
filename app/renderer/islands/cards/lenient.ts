// Card rendering that survives one bad diagram. The renderer fails the whole
// draft when any fence breaks its component's syntax, so a single misformatted
// timeline at the end of a seven-panel card turned the card into raw text.
// Shared by the card window (card.ts) and the card renderer (mcp.ts).

import { renderDoc, RenderError } from '../../vendor/am/src/render.js';

const FENCE_OPEN = /^(`{3,}|~{3,})\s*([^\s`]*)(.*)$/;
// Each pass demotes one fence; past this the draft is not a card with typos.
const MAX_BROKEN = 20;

/** renderDoc, but a fence that breaks its syntax is shown as its raw text
 * under a one-line warning, and the rest of the card renders as usual. */
export function renderCard(markdown: string, title: string): { html: string; broken: string[] } {
  let source = markdown;
  const broken: string[] = [];
  for (;;) {
    try {
      const { html } = renderDoc(source, {}, { template: 'doc', title });
      return { html, broken };
    } catch (e) {
      const err = e as RenderError & { line?: number; component?: string };
      if (!(e instanceof RenderError) || !err.component || !err.line || broken.length >= MAX_BROKEN) throw e;
      // err.line points inside the fence (or at it); walk up to its opening line.
      const lines = source.split('\n');
      let k = Math.min(err.line, lines.length) - 1;
      while (k >= 0 && FENCE_OPEN.exec(lines[k])?.[2]?.toLowerCase() !== err.component) k--;
      if (k < 0) throw e;
      const fence = FENCE_OPEN.exec(lines[k])![1];
      // An unknown language renders as a plain code block.
      lines.splice(k, 1, `> ⚠ 這個 ${err.component} 區塊格式有誤，以原文顯示：${err.message}`, '', `${fence}text`);
      broken.push(err.message);
      source = lines.join('\n');
    }
  }
}
