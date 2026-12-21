/**
 * source-locator — DOM element → source file:line resolution.
 *
 * Runs in the page's MAIN world (via chrome.scripting.executeScript with
 * world: 'MAIN'). Has access to React fiber bookkeeping, Svelte meta tags,
 * Vue parent component refs, etc. — all of which are stripped from
 * production builds, so this tool is dev / HMR / staging-only.
 *
 * Supported frameworks (in priority order):
 *   1. React — `__reactFiber$<random>` + `_debugSource` on the fiber chain
 *   2. Svelte (4) — `__svelte_meta.loc` on the DOM node or its ancestors
 *   3. Vue 3 — `__vueParentComponent.type.__file`
 *   4. Build-time injection — `data-source-loc="file:line:col"` attr on
 *      the node or an ancestor (future build-plugin fallback)
 *   5. Generic fallback — no framework debug info (production build, or a
 *      framework we don't know: Angular, vanilla, jQuery, ...). Returns
 *      grep-ready fingerprints (unique selector path, id/classes, visible
 *      text, key attributes, outerHTML snippet, ancestor chain) so the
 *      agent can locate the source in the codebase by searching, instead
 *      of getting a dead-end error.
 *
 * The function is intentionally self-contained (all helpers nested) so it
 * can be passed verbatim to chrome.scripting.executeScript. Do NOT import
 * symbols from outside this module into the function body; chrome's
 * scripting API serializes the function source and any closure references
 * become `undefined` in the page context.
 */

export interface SourceLocation {
  framework: 'react' | 'svelte' | 'vue' | 'data-attr';
  file: string;
  line: number;
  column: number;
  componentName: string | null;
}

export interface SourceLocatorError {
  error: 'not-found' | 'no-debug-info' | 'bad-args' | 'page-error';
  message?: string;
  hint?: string;
}

export interface GenericSourceFallback {
  framework: 'generic';
  /** Best-effort unique CSS selector path for the element. */
  selector: string;
  tag: string;
  id: string | null;
  classes: string[];
  /** Visible text, whitespace-collapsed, truncated. Grep this first. */
  text: string;
  /** Identifying attributes: data-*, role, aria-label, name, type, href, src. */
  attributes: Record<string, string>;
  /** outerHTML snippet, truncated. */
  outerHTML: string;
  /** Ancestor chain, nearest first: "tag#id.class.class". */
  ancestors: string[];
  hint: string;
}

export type SourceLocatorResult =
  | SourceLocation
  | GenericSourceFallback
  | SourceLocatorError;

/**
 * Resolve a DOM element identified by `selector` to its source file/line.
 * Self-contained; safe to pass to chrome.scripting.executeScript({ func, ... }).
 */
export function inspectSourceInPage(selector: string): SourceLocatorResult {
  if (typeof selector !== 'string' || !selector.trim()) {
    return { error: 'bad-args', message: 'selector must be a non-empty string' };
  }

  let el: Element | null;
  try {
    el = document.querySelector(selector);
  } catch (e: any) {
    return { error: 'bad-args', message: `Invalid selector: ${e?.message || e}` };
  }
  if (!el) {
    return {
      error: 'not-found',
      message: `No element matched selector: ${selector}`,
    };
  }

  // ───── 1. React fiber path ─────
  const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  if (fiberKey) {
    let fiber: any = (el as any)[fiberKey];
    let walked = 0;
    while (fiber && walked < 50) {
      if (fiber._debugSource) {
        const ds = fiber._debugSource;
        return {
          framework: 'react',
          file: String(ds.fileName || ''),
          line: Number(ds.lineNumber) || 0,
          column: Number(ds.columnNumber) || 0,
          componentName: pickReactComponentName(fiber),
        };
      }
      fiber = fiber.return;
      walked++;
    }
    // React present but no _debugSource — likely production build.
  }

  // ───── 2. Svelte meta path ─────
  let svelteEl: any = el;
  let svelteWalked = 0;
  while (svelteEl && svelteWalked < 50) {
    const meta = svelteEl.__svelte_meta;
    if (meta && meta.loc) {
      return {
        framework: 'svelte',
        file: String(meta.loc.file || ''),
        line: Number(meta.loc.line) || 0,
        column: Number(meta.loc.column) || 0,
        componentName:
          meta.name ||
          (svelteEl.__svelte_meta?.source && deriveSvelteName(meta.loc.file)) ||
          deriveSvelteName(meta.loc.file),
      };
    }
    svelteEl = svelteEl.parentElement;
    svelteWalked++;
  }

  // ───── 3. Vue 3 path ─────
  let vueEl: any = el;
  let vueWalked = 0;
  while (vueEl && vueWalked < 50) {
    const vp = vueEl.__vueParentComponent;
    if (vp && vp.type && vp.type.__file) {
      return {
        framework: 'vue',
        file: String(vp.type.__file),
        line: 0,
        column: 0,
        componentName: vp.type.__name || vp.type.name || null,
      };
    }
    vueEl = vueEl.parentElement;
    vueWalked++;
  }

  // ───── 4. data-source-loc fallback ─────
  let dataEl: Element | null = el;
  while (dataEl) {
    const loc = dataEl.getAttribute('data-source-loc');
    if (loc) {
      const parsed = parseDataSourceLoc(loc);
      if (parsed) {
        return {
          framework: 'data-attr',
          file: parsed.file,
          line: parsed.line,
          column: parsed.column,
          componentName: dataEl.getAttribute('data-source-name'),
        };
      }
    }
    dataEl = dataEl.parentElement;
  }

  // ───── 5. Generic fallback (any framework / production build) ─────
  return genericFallback(el);

  function genericFallback(node: Element): GenericSourceFallback {
    const attrs: Record<string, string> = {};
    for (const a of Array.from(node.attributes)) {
      if (
        a.name.startsWith('data-') ||
        ['role', 'aria-label', 'name', 'type', 'href', 'src', 'placeholder', 'title'].includes(a.name)
      ) {
        attrs[a.name] = a.value.slice(0, 200);
      }
    }
    const ancestors: string[] = [];
    let anc = node.parentElement;
    while (anc && ancestors.length < 5) {
      ancestors.push(describe(anc));
      anc = anc.parentElement;
    }
    return {
      framework: 'generic',
      selector: uniqueSelector(node),
      tag: node.tagName.toLowerCase(),
      id: node.id || null,
      classes: Array.from(node.classList).slice(0, 20),
      text: (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      attributes: attrs,
      outerHTML: node.outerHTML.slice(0, 600),
      ancestors,
      hint:
        'No framework debug info (production build or unsupported framework). ' +
        'Grep the codebase for the text, id, a distinctive class, or a data-* attribute above to find the source.',
    };
  }

  function describe(node: Element): string {
    let out = node.tagName.toLowerCase();
    if (node.id) out += `#${node.id}`;
    const cls = Array.from(node.classList).slice(0, 3);
    if (cls.length) out += `.${cls.join('.')}`;
    return out;
  }

  function uniqueSelector(node: Element): string {
    if (node.id) return `#${CSS.escape(node.id)}`;
    const parts: string[] = [];
    let cur: Element | null = node;
    while (cur && cur !== document.body && parts.length < 6) {
      let part = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).slice(0, 2);
      if (cls.length) part += `.${cls.map((c) => CSS.escape(c)).join('.')}`;
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(
          (c) => c.tagName === cur!.tagName,
        );
        if (sameTag.length > 1) {
          part += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(part);
      if (cur.id) {
        parts[0] = `#${CSS.escape(cur.id)}`;
        break;
      }
      cur = parent;
    }
    return parts.join(' > ');
  }

  // ───── nested helpers ─────

  function pickReactComponentName(fiber: any): string | null {
    let f: any = fiber;
    while (f) {
      const t = f.type;
      if (t) {
        if (typeof t === 'string') {
          // host element — skip up to a real component
        } else if (typeof t === 'function') {
          return t.displayName || t.name || null;
        } else if (typeof t === 'object') {
          const candidate = t.displayName || t.render?.displayName || t.render?.name;
          if (candidate) return candidate;
        }
      }
      f = f.return;
    }
    return null;
  }

  function deriveSvelteName(filePath: string | undefined): string | null {
    if (!filePath) return null;
    const base = filePath.split('/').pop() || filePath;
    const stem = base.replace(/\.svelte$/, '');
    return stem || null;
  }

  function parseDataSourceLoc(
    raw: string,
  ): { file: string; line: number; column: number } | null {
    // Format: "file:line" or "file:line:col"
    const last = raw.lastIndexOf(':');
    if (last === -1) return null;
    const second = raw.lastIndexOf(':', last - 1);
    if (second === -1) {
      const file = raw.slice(0, last);
      const line = Number(raw.slice(last + 1));
      if (!file || !Number.isFinite(line)) return null;
      return { file, line, column: 0 };
    }
    const file = raw.slice(0, second);
    const line = Number(raw.slice(second + 1, last));
    const column = Number(raw.slice(last + 1));
    if (!file || !Number.isFinite(line) || !Number.isFinite(column)) return null;
    return { file, line, column };
  }
}
