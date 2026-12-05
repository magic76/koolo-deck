<!--
  Workflows pane — hosts the Workflows editor island (s4) inline. With
  the settings-view now owned by this Svelte panel, the old external
  `mount(WorkflowsEditor, #workflows-editor-mount)` from sidepanel.ts
  is replaced by direct composition. Keeps the editor lifecycle tied
  to pane visibility: Svelte tears it down when the user navigates
  elsewhere and re-creates it on return — cheap, and avoids the
  stale-reference hazard of sharing a DOM mount target across lifetimes.
-->
<script lang="ts">
  import WorkflowsEditor from '../workflows-editor/WorkflowsEditor.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;
</script>

<div class="settings-pane" data-pane="workflows">
  <div class="settings-section">
    <h3>{s.pane.workflows.title}</h3>
    <p class="settings-hint">
      {@html s.pane.workflows.hint}
    </p>
    <WorkflowsEditor />
  </div>
</div>
