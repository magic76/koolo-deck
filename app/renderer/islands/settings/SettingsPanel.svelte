<script lang="ts">
  import { onMount } from 'svelte';
  import { activePane, type SettingsPane, loadAgentRoles } from './store';
  import AppearancePane from './AppearancePane.svelte';
  import GeneralPane from './GeneralPane.svelte';
  import RolesPane from './RolesPane.svelte';
  import ModelsPane from './ModelsPane.svelte';
  import WorkflowsPane from './WorkflowsPane.svelte';
  import PresetsPane from './PresetsPane.svelte';
  import IntegrationsPane from './IntegrationsPane.svelte';
  import McpServersPane from './McpServersPane.svelte';
  import NotificationsPane from './NotificationsPane.svelte';
  import AdvancedPane from './AdvancedPane.svelte';
  import HooksPane from './HooksPane.svelte';
  import SystemPane from './SystemPane.svelte';
  import WorkspaceIOPane from './WorkspaceIOPane.svelte';
  import HelpPane from './HelpPane.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  interface NavItem {
    id: SettingsPane;
    label: string;
    icon: string;
    count?: number;
  }
  interface NavGroup {
    label: string;
    items: NavItem[];
  }

  let roleCount = $state(0);

  onMount(() => {
    void loadAgentRoles().then((r) => { roleCount = r.length; });
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  });

  void $effectiveLocale;
  const s = $derived($strings);

  const groups = $derived<NavGroup[]>([
    {
      label: s.settings.navGroups.appearance,
      items: [
        { id: 'appearance', label: s.settings.navItems.appearance, icon: '🎨' },
      ],
    },
    {
      label: s.settings.navGroups.agents,
      items: [
        { id: 'general', label: s.settings.navItems.general, icon: '⚙️' },
        { id: 'roles', label: s.settings.navItems.roles, icon: '🤖', count: roleCount || undefined },
        { id: 'models', label: s.settings.navItems.models, icon: '🧠' },
        { id: 'workflows', label: s.settings.navItems.workflows, icon: '📝' },
        { id: 'presets', label: 'Presets', icon: '⚡' },
      ],
    },
    {
      label: s.settings.navGroups.integrations,
      items: [
        { id: 'integrations', label: s.settings.navItems.integrations, icon: '🔌' },
        { id: 'mcp-servers', label: s.settings.navItems.mcpServers, icon: '🛜' },
        { id: 'notifications', label: s.settings.navItems.notifications, icon: '🔔' },
      ],
    },
    {
      label: s.settings.navGroups.advanced,
      items: [
        { id: 'advanced', label: s.settings.navItems.advanced, icon: '🔧' },
        { id: 'hooks', label: s.settings.navItems.hooks, icon: '🪝' },
        { id: 'system', label: s.settings.navItems.system, icon: '🖥️' },
        { id: 'workspace-io', label: s.settings.navItems.workspaceIO, icon: '📦' },
        { id: 'help', label: s.settings.navItems.help, icon: '❓' },
      ],
    },
  ]);

  const paneMeta = $derived<Record<SettingsPane, { title: string; sub: string }>>(
    s.settings.paneMeta as Record<SettingsPane, { title: string; sub: string }>,
  );

  interface SearchEntry {
    pane: SettingsPane;
    category: string;
    section: string;
    label: string;
    keywords: string[];
  }

  const searchIndex: SearchEntry[] = [
    { pane: 'general', category: 'Agents', section: 'Quick Start', label: 'Terminal Command', keywords: ['terminal', 'command', 'cli', 'start', 'claude'] },
    { pane: 'general', category: 'Agents', section: 'Quick Start', label: 'Default Working Directory', keywords: ['project', 'root', 'cwd', 'directory', 'working'] },
    { pane: 'general', category: 'Agents', section: 'Quick Start', label: 'Onboarding', keywords: ['onboarding', 'welcome', 'walkthrough'] },
    { pane: 'general', category: 'Agents', section: 'Agent Roles', label: 'Agent Roles', keywords: ['role', 'agent', 'config', 'manage'] },
    { pane: 'general', category: 'Agents', section: 'Dynamic Island', label: 'Dynamic Island', keywords: ['notch', 'menu', 'bar', 'island', 'dynamic'] },
    { pane: 'general', category: 'Agents', section: 'Desktop Pet', label: 'Desktop Pet', keywords: ['pet', 'character', 'animation', 'desktop'] },
    { pane: 'general', category: 'Agents', section: 'Help', label: 'Help', keywords: ['help', 'onboarding', 'welcome'] },
    { pane: 'roles', category: 'Agents', section: 'Agent Roles', label: 'Agent Roles', keywords: ['role', 'agent', 'config', 'manage', 'sidebar'] },
    { pane: 'models', category: 'Agents', section: 'Claude models', label: 'Claude models', keywords: ['model', 'claude', 'ai', 'sonnet', 'opus'] },
    { pane: 'models', category: 'Agents', section: 'OpenCode models', label: 'OpenCode models', keywords: ['model', 'opencode', 'glm'] },
    { pane: 'workflows', category: 'Agents', section: 'Workflow templates', label: 'Workflow templates', keywords: ['workflow', 'template', 'plan', 'markdown'] },
    { pane: 'presets', category: 'Agents', section: 'Presets', label: 'Presets', keywords: ['preset', 'quick', 'fab', 'prompt', 'shortcut'] },
    { pane: 'integrations', category: 'Integrations', section: 'Browser Extension', label: 'Browser Extension', keywords: ['browser', 'extension', 'chrome', 'companion'] },
    { pane: 'mcp-servers', category: 'Integrations', section: 'MCP Servers', label: 'MCP Servers', keywords: ['mcp', 'server', 'tool', 'registry'] },
    { pane: 'notifications', category: 'Integrations', section: 'Sound', label: 'Notification Sound', keywords: ['sound', 'ding', 'notify', 'audio', 'glass'] },
    { pane: 'notifications', category: 'Integrations', section: 'Telegram', label: 'Telegram', keywords: ['telegram', 'bot', 'notification', 'token', 'chat'] },
    { pane: 'advanced', category: 'Advanced', section: 'Commands', label: 'Worker Default Command', keywords: ['worker', 'command', 'spawn', 'adhoc'] },
    { pane: 'advanced', category: 'Advanced', section: 'Commands', label: 'Context Polling', keywords: ['context', 'poll', 'cpu', 'transcript'] },
    { pane: 'advanced', category: 'Advanced', section: 'Context Bar', label: 'Context Bar (statusline)', keywords: ['statusline', 'context', 'bar', 'shell', 'prompt'] },
    { pane: 'advanced', category: 'Advanced', section: 'Opencode Context Bar', label: 'Opencode Context Bar', keywords: ['opencode', 'context', 'bar', 'tui', 'plugin'] },
    { pane: 'hooks', category: 'Advanced', section: 'Claude Code Hooks', label: 'Claude Code Hooks', keywords: ['hook', 'claude', 'stop', 'session'] },
    { pane: 'hooks', category: 'Advanced', section: 'Codex Hooks', label: 'Codex CLI Hooks', keywords: ['hook', 'codex', 'cli', 'stop', 'session', 'permission'] },
    { pane: 'system', category: 'Advanced', section: 'Updates', label: 'App Updates', keywords: ['update', 'version', 'download', 'check', 'latest'] },
    { pane: 'system', category: 'Advanced', section: 'Prerequisites', label: 'Prerequisites', keywords: ['xcode', 'git', 'prerequisite', 'cli', 'tools'] },
    { pane: 'system', category: 'Advanced', section: 'Memory', label: 'Memory', keywords: ['memory', 'remember', 'agent', 'scan', 'folder'] },
    { pane: 'system', category: 'Advanced', section: 'Diagnostics', label: 'Diagnostics', keywords: ['diagnostic', 'pty', 'mcp', 'troubleshoot', 'port', '18316'] },
    { pane: 'workspace-io', category: 'Advanced', section: 'Workspace', label: 'Workspace Export/Import', keywords: ['workspace', 'export', 'import', 'backup', 'restore', 'json'] },
    { pane: 'appearance', category: 'Appearance', section: 'Appearance', label: 'Appearance', keywords: ['theme', 'appearance', 'look'] },
  ];

  let searchQuery = $state('');
  let searchInput: HTMLInputElement | undefined = $state();
  let searchFocused = $state(false);

  const searchResults = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return searchIndex
      .filter((e) =>
        e.label.toLowerCase().includes(q) ||
        e.section.toLowerCase().includes(q) ||
        e.keywords.some((k) => k.includes(q)),
      )
      .slice(0, 12);
  });

  function onSearchInput(e: Event): void {
    searchQuery = (e.target as HTMLInputElement).value;
  }

  function onSearchKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      searchQuery = '';
      searchInput?.blur();
    }
  }

  function pickResult(p: SettingsPane): void {
    activePane.set(p);
    searchQuery = '';
    searchInput?.blur();
  }

  function onGlobalKey(e: KeyboardEvent): void {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
      const settingsView = document.getElementById('settings-view');
      if (settingsView && !settingsView.classList.contains('hidden')) {
        e.preventDefault();
        e.stopPropagation();
        searchInput?.focus();
        searchInput?.select();
      }
    }
  }
</script>

<div id="settings-header">
  <button id="btn-settings-back" aria-label={s.settings.backLabel}>←</button>
  <span class="settings-title">{s.settings.title}</span>
  <div class="settings-search-wrap">
    <svg class="settings-search-icon" viewBox="0 0 16 16" fill="none">
      <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.5"/>
      <path d="M11 11l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    </svg>
    <input
      class="settings-search-input"
      type="text"
      placeholder={s.settings.searchPlaceholder}
      bind:this={searchInput}
      value={searchQuery}
      oninput={onSearchInput}
      onkeydown={onSearchKeyDown}
      onfocus={() => searchFocused = true}
      onblur={() => setTimeout(() => searchFocused = false, 150)}
    />
    <span class="settings-search-kbd">⌘⇧S</span>
    {#if searchFocused && searchResults.length > 0}
      <div class="settings-search-results">
        {#each searchResults as r (r.label + r.section)}
          <button
            type="button"
            class="settings-search-result"
            onmousedown={(e) => { e.preventDefault(); pickResult(r.pane); }}
          >
            <span class="settings-search-cat">{r.category}</span>
            <span class="settings-search-name">{r.label}</span>
            <span class="settings-search-hint">{r.section}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
</div>

<div id="settings-content">
  <div id="settings-nav">
    {#each groups as g (g.label)}
      <div class="settings-nav-group">
        <div class="settings-nav-label">{g.label}</div>
        {#each g.items as item (item.id)}
          <button
            type="button"
            class="settings-nav-btn"
            class:active={$activePane === item.id}
            data-pane={item.id}
            onclick={() => activePane.set(item.id)}
          >
            <span class="settings-nav-icon">{item.icon}</span>
            <span class="settings-nav-text">{item.label}</span>
            {#if item.count !== undefined}
              <span class="settings-nav-count">{item.count}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/each}
  </div>

  <div id="settings-panes">
    <div class="settings-pane-header">
      <div class="settings-pane-title">{$activePane ? paneMeta[$activePane].title : ''}</div>
      <div class="settings-pane-sub">{$activePane ? paneMeta[$activePane].sub : ''}</div>
    </div>
    {#if $activePane === 'appearance'}          <AppearancePane />
    {:else if $activePane === 'general'}        <GeneralPane />
    {:else if $activePane === 'roles'}         <RolesPane />
    {:else if $activePane === 'models'}        <ModelsPane />
    {:else if $activePane === 'workflows'}     <WorkflowsPane />
    {:else if $activePane === 'presets'}      <PresetsPane />
    {:else if $activePane === 'integrations'}  <IntegrationsPane />
    {:else if $activePane === 'mcp-servers'}   <McpServersPane />
    {:else if $activePane === 'notifications'} <NotificationsPane />
    {:else if $activePane === 'advanced'}      <AdvancedPane />
    {:else if $activePane === 'hooks'}         <HooksPane />
    {:else if $activePane === 'system'}        <SystemPane />
    {:else if $activePane === 'workspace-io'}  <WorkspaceIOPane />
    {:else if $activePane === 'help'}         <HelpPane />
    {/if}
  </div>
</div>
