<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi, type McpServerEntry } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';
  import { nativeConfirm } from '../../lib/confirm';

  const api = getApi();
  const available = !!api?.mcpServersList;

  let servers = $state<McpServerEntry[]>([]);
  let loading = $state(true);
  let busy = $state('');
  let editingName = $state('');
  let editingConfig = $state('');
  let editError = $state('');

  const s = $derived($strings);
  void $effectiveLocale;

  async function refresh(): Promise<void> {
    if (!api?.mcpServersList) return;
    loading = true;
    servers = await api.mcpServersList();
    loading = false;
  }

  onMount(() => { void refresh(); });

  async function toggle(server: McpServerEntry, enabled: boolean): Promise<void> {
    busy = server.name;
    await api?.mcpServersToggle?.({ name: server.name, enabled, targets: server.targets });
    busy = '';
    await refresh();
  }

  async function remove(server: McpServerEntry): Promise<void> {
    if (!(await nativeConfirm(`Delete ${server.name} from ${server.targets.join(' + ')}?`))) return;
    busy = server.name;
    await api?.mcpServersDelete?.({ name: server.name, targets: server.targets });
    busy = '';
    await refresh();
  }

  function startEdit(server: McpServerEntry): void {
    editingName = server.name;
    editingConfig = JSON.stringify(server.config, null, 2);
    editError = '';
  }

  function cancelEdit(): void {
    editingName = '';
    editingConfig = '';
    editError = '';
  }

  async function saveEdit(): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(editingConfig);
    } catch (e) {
      editError = `Invalid JSON: ${(e as Error).message}`;
      return;
    }
    const server = servers.find((s2) => s2.name === editingName);
    if (!server) return;
    busy = editingName;
    const r = await api?.mcpServersEdit?.({ name: editingName, config: parsed, targets: server.targets });
    busy = '';
    if (!r?.ok) {
      editError = r?.error || 'Save failed';
      return;
    }
    cancelEdit();
    await refresh();
  }

  function typeOf(server: McpServerEntry): string {
    const t2 = (server.config as any)?.type;
    if (t2) return String(t2);
    if ((server.config as any)?.command) return 'local';
    if ((server.config as any)?.url) return 'remote';
    return '?';
  }
</script>

{#if available}
  <div class="settings-pane" data-pane="mcp-servers">
    <div class="settings-section">
      <h3>{s.pane.mcp.title}</h3>
      <div class="settings-hint">
        {@html s.pane.mcp.hint}
      </div>
    </div>

    {#if loading}
      <div class="settings-hint">{s.pane.mcp.loadingHint}</div>
    {:else if servers.length === 0}
      <div class="settings-hint">{s.pane.mcp.emptyHint}</div>
    {:else}
      <div class="mcp-list">
        {#each servers as server (server.name)}
          <div class="mcp-row" data-enabled={server.enabled}>
            <div class="mcp-row-main">
              <div class="mcp-row-header">
                <span class="mcp-name">{server.name}</span>
                <span class="mcp-type">{typeOf(server)}</span>
                <span class="mcp-targets">{server.targets.join(' + ')}</span>
              </div>
              {#if editingName === server.name}
                <div class="mcp-edit">
                  <textarea bind:value={editingConfig} rows="8" spellcheck="false"></textarea>
                  {#if editError}
                    <div class="mcp-edit-error">{editError}</div>
                  {/if}
                  <div class="mcp-edit-actions">
                    <button type="button" onclick={saveEdit} disabled={busy === server.name}>
                      {busy === server.name ? s.pane.mcp.savingBtn : s.pane.mcp.saveBtn}
                    </button>
                    <button type="button" onclick={cancelEdit}>{s.pane.mcp.cancelBtn}</button>
                  </div>
                </div>
              {:else}
                <pre class="mcp-config">{JSON.stringify(server.config, null, 2)}</pre>
              {/if}
            </div>
            <div class="mcp-row-actions">
              <label class="mcp-toggle">
                <input
                  type="checkbox"
                  checked={server.enabled}
                  onchange={(e) => toggle(server, (e.target as HTMLInputElement).checked)}
                  disabled={busy === server.name || editingName === server.name}
                />
                {s.pane.mcp.enabledLabel}
              </label>
              {#if editingName !== server.name}
                <button type="button" onclick={() => startEdit(server)} disabled={busy === server.name}>
                  {s.pane.mcp.editBtn}
                </button>
              {/if}
              <button type="button" onclick={() => remove(server)} disabled={busy === server.name || editingName === server.name}>
                {s.pane.mcp.deleteBtn}
              </button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .mcp-list { display: flex; flex-direction: column; gap: 12px; }
  .mcp-row { border: 1px solid color-mix(in srgb, var(--fg) 10%, transparent); border-radius: 8px; padding: 12px; display: flex; gap: 12px; }
  .mcp-row[data-enabled="false"] { opacity: 0.5; }
  .mcp-row-main { flex: 1; min-width: 0; }
  .mcp-row-header { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
  .mcp-name { font-weight: 600; }
  .mcp-type { font-size: 0.75em; padding: 1px 6px; border-radius: 4px; background: color-mix(in srgb, var(--fg) 10%, transparent); }
  .mcp-targets { font-size: 0.75em; opacity: 0.5; }
  .mcp-config { font-size: 0.8em; opacity: 0.7; overflow-x: auto; max-height: 200px; margin: 0; white-space: pre-wrap; word-break: break-all; }
  .mcp-row-actions { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; flex-shrink: 0; }
  .mcp-toggle { display: flex; align-items: center; gap: 4px; font-size: 0.85em; cursor: pointer; }
  .mcp-edit textarea { width: 100%; font-family: monospace; font-size: 0.8em; background: rgba(0,0,0,0.3); color: inherit; border: 1px solid color-mix(in srgb, var(--fg) 20%, transparent); border-radius: 4px; padding: 8px; resize: vertical; }
  .mcp-edit-error { color: var(--danger); font-size: 0.8em; margin: 4px 0; }
  .mcp-edit-actions { display: flex; gap: 8px; margin-top: 6px; }
</style>
