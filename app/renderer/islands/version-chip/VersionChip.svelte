<script lang="ts">
  import { versionUpdate, downloadState } from './store';
  import { activePane } from '../settings/store';

  function openUpdateSettings() {
    activePane.set('system');
    document.getElementById('btn-settings')?.click();
  }
</script>

{#if $versionUpdate?.hasUpdate}
  <button
    class="version-chip {$downloadState === 'ready' ? 'ready' : ''}"
    onclick={openUpdateSettings}
    title={$downloadState === 'ready'
      ? `v${$versionUpdate.latest} downloaded — click to install`
      : `New version v${$versionUpdate.latest} available — click to update`}
  >
    {#if $downloadState === 'ready'}
      v{$versionUpdate.latest} ready
    {:else}
      ↑ v{$versionUpdate.latest}
    {/if}
  </button>
{/if}

<style>
  .version-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 22px;
    padding: 0 8px;
    font-size: 11px;
    font-weight: 500;
    color: var(--warning);
    background: rgba(240, 192, 96, 0.1);
    border: 1px solid rgba(240, 192, 96, 0.3);
    border-radius: 11px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.15s, border-color 0.15s;
  }
  .version-chip:hover {
    background: rgba(240, 192, 96, 0.2);
    border-color: rgba(240, 192, 96, 0.5);
  }
  .version-chip.ready {
    color: var(--success);
    background: rgba(78, 201, 176, 0.1);
    border-color: rgba(78, 201, 176, 0.4);
  }
</style>
