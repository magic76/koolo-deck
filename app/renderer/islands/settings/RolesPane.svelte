<script lang="ts">
  import { onMount } from 'svelte';
  import { openRolesView } from '../../roles';
  import { loadAgentRoles, type RoleConfig } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let roles = $state<RoleConfig[]>([]);

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    void loadAgentRoles().then((r) => { roles = r; });
  });
</script>

<div class="settings-pane" data-pane="roles">
  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.roles.title}</h3>
      <button type="button" id="btn-open-roles" onclick={() => openRolesView()}>{s.pane.roles.manageBtn}</button>
    </div>
    <div class="settings-hint">
      {s.pane.roles.hint}
    </div>
    {#if roles.length > 0}
      <div class="settings-hint" style="margin-top:6px">
        <strong>{roles.length}</strong> {s.pane.roles.rolesConfiguredLabel} {roles.map((r) => r.role).join(', ')}
      </div>
    {/if}
  </div>
</div>
