<!--
  Integrations pane — browser extension install helper. Only the
  ExtensionInstall sub-section exists currently; split out so each
  pane file mirrors the structure convention.
-->
<script lang="ts">
  import ExtensionInstall from './ExtensionInstall.svelte';
</script>

<div class="settings-pane" data-pane="integrations">
  <ExtensionInstall />
</div>
