<!--
  Root Svelte component. Intentionally near-empty for now — per-island
  mount is the pattern (see CONVENTION.md §OQ1). `sidepanel.ts` calls
  `mount(Island, { target: document.getElementById('island-mount') })`
  for each migrated island; App.svelte is a deferred consolidation step
  that can absorb tab/view orchestration once every island has migrated.

  Until then this file exists so imports resolve and the build pipeline
  has something end-to-end to compile. It renders nothing visible.
-->
<script lang="ts">
  // Placeholder — `let { ... } = $props()` pattern lands here when any
  // caller actually passes props. Keep intentionally empty to avoid
  // accidentally coupling islands to a shared root before we need to.
</script>
