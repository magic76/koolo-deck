// Types for the one entry point Crew Deck uses from the vendored renderer.
export interface RenderResult {
  html: string;
  warnings: unknown[];
  stats: { panels: number; components: Record<string, number> };
  meta: Record<string, unknown>;
}
export class RenderError extends Error {}
export class LintError extends Error {}
export function renderDoc(
  source: string,
  overrides?: Record<string, unknown>,
  defaults?: Record<string, unknown>,
): RenderResult;
