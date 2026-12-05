/**
 * One set of colors, sizes and icons for every companion surface: the panel,
 * the headers drawer and the modal each live in their own shadow root, so
 * the tokens are a declaration string each root drops into its `:host`.
 * Type scale is 12 / 13 / 14px only; radius is 6 / 8 / 12px only.
 */

export const TOKENS = `
  --bg: #18181b;
  --surface: #202024;
  --surface-2: #27272a;
  --border: #2e2e33;
  --border-strong: #3f3f46;
  --text: #e4e4e7;
  --muted: #9ca3af;
  --faint: #71717a;
  --accent: #3b82f6;
  --accent-hover: #2563eb;
  --accent-soft: rgba(59, 130, 246, 0.15);
  --accent-line: rgba(59, 130, 246, 0.4);
  --accent-text: #93c5fd;
  --ok: #22c55e;
  --warn-soft: rgba(245, 158, 11, 0.15);
  --warn-text: #fbbf24;
  --danger: #f87171;
  --danger-soft: rgba(248, 113, 113, 0.15);
  --fs-s: 12px;
  --fs: 13px;
  --fs-l: 14px;
  --r-s: 6px;
  --r: 8px;
  --r-l: 12px;
  --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --mono: ui-monospace, Menlo, monospace;
`;

const svg = (body: string, width = 2) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  select: svg('<circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>'),
  draw: svg('<rect x="3" y="3" width="18" height="18" rx="3" stroke-dasharray="4 3"/><path d="M8 16l1.5-4.5L15 6l3 3-5.5 5.5z"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>'),
  react: svg('<circle cx="12" cy="12" r="1.6" fill="currentColor"/><ellipse cx="12" cy="12" rx="10" ry="4"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(120 12 12)"/>', 1.7),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  send: svg('<path d="M12 19V5M6 11l6-6 6 6"/>', 2.2),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
};
