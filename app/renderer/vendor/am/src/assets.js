// Crew Deck: upstream reads these with node:fs at run time. Vite inlines them
// at build time instead, so the renderer needs no file access. Video assets are
// left out — the app does not render explainer videos.
import { composeRuntime } from './runtime/compose.js';
import BASE_CSS_RAW from './themes/base.css?raw';
import PAGE_JS from './runtime/page.js?raw';
import PLAN_JS from './runtime/layout-plan.js?raw';
import DOM_JS from './runtime/layout-dom.js?raw';

export const VERSION = '0.4.12';
export const BASE_CSS = BASE_CSS_RAW;
export const RUNTIME_JS = composeRuntime({ page: PAGE_JS, plan: PLAN_JS, dom: DOM_JS });
export const VIDEO_CSS = '';
export const VIDEO_JS = '';
