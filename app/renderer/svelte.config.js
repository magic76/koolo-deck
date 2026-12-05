// Svelte 5 config — vitePreprocess lets `<script lang="ts">` blocks
// use TypeScript. No other preprocessing (no SCSS, no PostCSS) since
// we're hand-writing scoped CSS per CONVENTION.md §CSS.
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

export default {
  preprocess: vitePreprocess(),
  compilerOptions: {
    // Runes are the default in Svelte 5 for `.svelte` files; setting
    // this explicitly locks it — prevents accidental classic-mode
    // components sneaking in during migration.
    runes: true,
  },
};
