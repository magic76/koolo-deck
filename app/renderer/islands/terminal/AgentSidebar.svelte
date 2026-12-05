<!--
  Agent sidebar body — list of AgentCard grouped by team/tag, plus
  Ephemeral + Shells buckets. Port of renderAgentSidebarImmediate from
  terminal-sidebar.ts (s10 phase 2).

  Reactivity model (see CONVENTION.md §Store pattern + docs/svelte-
  migration/terminal-addendum.md):

    * terminals Map lives imperatively in terminal.ts and mutates in ~15
      places. Each mutator calls renderAgentSidebar() as before, which
      is now a thin shim over bumpTerminals() in stores/terminals.ts.
    * $derived.by below reads terminalsTick as a dependency and
      synchronously re-computes groupings from the live Map.
    * Per-group collapse state is its own store (collapsedGroups),
      read reactively.

  Context menus + inline title editor are also Svelte now: CardMenu is
  mounted once at the bottom of this component and subscribes to the
  menuState store (islands/terminal/stores/context-menu.ts). AgentCard
  opens it by calling openCardMenu directly into the store — no callback
  props.
-->
<script lang="ts">
  import type { TerminalInstance } from '../../terminal';
  import { terminals, availableRoles, termOrder } from '../../terminal';
  import { teamGroups, teamForRole, leaderForTag, saveTeams, sharedProjects, teamProject, type TeamGroup } from '../../teams';
  import {
    terminalsTick, collapsedGroups, toggleGroup,
  } from '../../stores/terminals';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';
  import AgentCard from './AgentCard.svelte';
  import CardMenu from './CardMenu.svelte';
  import { openTeamDocs } from '../../team-docs.js';

  // Read dependency so the $derived below refreshes each time any code
  // path calls bumpTerminals() / renderAgentSidebar(). Value itself is
  // unused; the subscription is the point.
  let _tick = $state(0);
  terminalsTick.subscribe((v) => (_tick = v));

  // Team reorders mutate the imported `teamGroups` array but don't trigger
  // terminalsTick. Listen for the change event and bump a separate
  // counter so the $derived.by below re-runs.
  let _teamsTick = $state(0);
  if (typeof window !== 'undefined') {
    window.addEventListener('team-groups-changed', () => { _teamsTick++; });
  }

  // Collapse state from store. `$store` auto-subscribes.

  const isManager = (t: TerminalInstance): boolean => {
    const cfg = availableRoles.find((r) => r.role === t.role);
    return t.role === 'manager' || cfg?.tag === 'manager';
  };

  const orderIndex = (t: TerminalInstance): number => {
    const i = termOrder.indexOf(t.id);
    return i >= 0 ? i : 1_000_000 + t.id;
  };
  const sortByOrder = (a: TerminalInstance, b: TerminalInstance): number => {
    const aIdx = orderIndex(a), bIdx = orderIndex(b);
    if (aIdx !== bIdx) return aIdx - bIdx;
    const aM = a.role === 'manager' ? 0 : 1;
    const bM = b.role === 'manager' ? 0 : 1;
    return aM - bM;
  };
  const mgrFirst = (a: TerminalInstance, b: TerminalInstance): number => {
    const am = isManager(a) ? 0 : 1;
    const bm = isManager(b) ? 0 : 1;
    if (am !== bm) return am - bm;
    return sortByOrder(a, b);
  };

  // Single $derived.by that re-groups everything on tick/filter change.
  // Returned shape is consumed directly by the template's each-blocks.
  interface GroupedView {
    teamList: Array<{ key: string; label: string; items: TerminalInstance[]; projectName?: string }>;
    tagList:  Array<{ key: string; label: string; items: TerminalInstance[] }>;
    ephemeral: TerminalInstance[];
    shells: TerminalInstance[];
    hasGroups: boolean;
    totalBuckets: number;
  }

  const view: GroupedView = $derived.by(() => {
    // deps
    void _tick;
    void _teamsTick;

    const all = Array.from(terminals.values());
    const visible = all;

    // Bug preserved from vanilla: ephemeral workers DO carry a synthetic
    // role, so key off inst.ephemeral directly. Previously we filtered
    // by !role and adhoc workers vanished from the sidebar.
    //
    // Exception: an ephemeral terminal whose role was dragged into a team
    // should render under that team, not the Ephemeral bucket — otherwise
    // the drop updates team.roles but the card never visibly moves. Team
    // membership wins over the ephemeral bucketing.
    const inTeam = (t: TerminalInstance) => !!t.role && !!teamForRole(t.role);
    const ephemeral = visible.filter((t) => t.ephemeral && !inTeam(t)).sort(sortByOrder);
    const shells = visible.filter((t) => !t.ephemeral && !t.role).sort(sortByOrder);
    const roleTerms = visible.filter((t) => t.role && (!t.ephemeral || inTeam(t))).sort(sortByOrder);

    const tagBuckets = new Map<string, TerminalInstance[]>();
    const teamBuckets = new Map<string, TerminalInstance[]>();
    const teamMeta = new Map<string, { name: string; id: string }>();
    for (const t of roleTerms) {
      const team = teamForRole(t.role);
      if (team) {
        const k = `team:${team.id}`;
        if (!teamBuckets.has(k)) {
          teamBuckets.set(k, []);
          teamMeta.set(k, { name: team.name, id: team.id });
        }
        teamBuckets.get(k)!.push(t);
        continue;
      }
      const cfg = availableRoles.find((r) => r.role === t.role);
      const bucket = (cfg?.tag || '').trim() || 'Team';
      if (!tagBuckets.has(bucket)) tagBuckets.set(bucket, []);
      tagBuckets.get(bucket)!.push(t);
    }
    for (const [, items] of tagBuckets) items.sort(mgrFirst);
    for (const [, items] of teamBuckets) items.sort(mgrFirst);

    const totalBuckets = tagBuckets.size + teamBuckets.size;
    const hasGroups = roleTerms.length > 0 && (
      shells.length > 0 || ephemeral.length > 0 || totalBuckets > 1
    );

    // Team buckets, in the user-defined teamGroups order.
    //
    // Defensive dedup by team.id: chrome.storage.local['teamGroups']
    // has been observed (very rarely) to contain two entries with the
    // same id — likely a leftover from an old migration write race.
    // Without this guard the resulting `key: team:<id>` collisions
    // crash Svelte's keyed each block at boot (each_key_duplicate).
    // Log once when seen so we can spot stale state without silently
    // dropping data.
    const teamList: GroupedView['teamList'] = [];
    const seenTeamIds = new Set<string>();
    for (const team of teamGroups) {
      if (seenTeamIds.has(team.id)) {
        console.warn(`[sidebar] duplicate team id="${team.id}" name="${team.name}" — second entry skipped`);
        continue;
      }
      seenTeamIds.add(team.id);
      const k = `team:${team.id}`;
      // Preserve every team — even ones with zero roles — so a newly
      // created empty team shows up in the sidebar immediately with an
      // actionable empty-state hint. `items ?? []` keeps the type as a
      // concrete array (never undefined) for the template's each-block.
      const items = teamBuckets.get(k) ?? [];
      const label = team.leader ? `${team.name} 👑 ${team.leader}` : team.name;
      teamList.push({ key: k, label, items, projectName: teamProject(team)?.name });
    }

    // Tag buckets, sorted so 'helper' → -1 (always pinned top, even
    // above manager — Helper is the system role for first-time users
    // and should never get visually buried), 'manager' → 0,
    // 'Team' (untagged) → 10, rest alphabetical.
    const tagPriority = (tag: string): number => {
      if (tag === 'helper') return -1;
      if (tag === 'manager') return 0;
      if (tag === 'Team') return 10;
      return 5;
    };
    const sortedTags = Array.from(tagBuckets.keys()).sort(
      (a, b) => tagPriority(a) - tagPriority(b) || a.localeCompare(b),
    );
    const tagList: GroupedView['tagList'] = sortedTags.map((tag) => {
      const lead = leaderForTag(tag);
      const label = lead ? `${tag} 👑 ${lead}` : tag;
      return { key: `tag:${tag}`, label, items: tagBuckets.get(tag)! };
    });

    return { teamList, tagList, ephemeral, shells, hasGroups, totalBuckets };
  });

  // Headers are rendered when there's >1 bucket OR when role terms
  // coexist with ephemeral/shells. Empty teams need a header even when
  // they're the only team so the name and edit actions remain available.
  const showHeaders = $derived(
    view.hasGroups ||
    view.totalBuckets > 1 ||
    view.teamList.length > 1 ||
    view.teamList.some((team) => team.items.length === 0),
  );

  function isCollapsed(key: string): boolean {
    return !!$collapsedGroups[key];
  }

  // ---- Team header drag-to-reorder ----
  // Only team groups (key prefix `team:`) are draggable. Tag groups,
  // ephemeral, shells stay anchored — they don't have a persisted order.
  let dragTeamId: string | null = $state(null);
  let dragOverTeamId: string | null = $state(null);

  function teamIdFromKey(key: string): string | null {
    return key.startsWith('team:') ? key.slice(5) : null;
  }
  function isTeamIsolated(teamId: string | null): boolean {
    if (!teamId) return false;
    return teamGroups.find((t) => t.id === teamId)?.isolated === true;
  }

  function onTeamDragStart(e: DragEvent, teamId: string) {
    dragTeamId = teamId;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', teamId);
    }
  }
  function onTeamDragOver(e: DragEvent, teamId: string) {
    if (dragTeamId === teamId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    dragOverTeamId = teamId;
  }
  function onTeamDragLeave(e: DragEvent, teamId: string) {
    const relatedTarget = e.relatedTarget;
    const header = e.currentTarget as HTMLElement;
    if (!(relatedTarget instanceof Node) || !header.contains(relatedTarget)) {
      if (dragOverTeamId === teamId) dragOverTeamId = null;
    }
  }
  async function onTeamDrop(e: DragEvent, targetTeamId: string) {
    e.preventDefault();
    dragOverTeamId = null;
    const raw = e.dataTransfer?.getData('text/plain') ?? '';
    // Reassigning a role to a team needs only the role NAME — the terminal
    // id is irrelevant here. Accept any id segment (numeric, empty, or a
    // still-initializing "undefined"/NaN for a freshly created role) so the
    // drop never silently falls through to the team-reorder branch. A team
    // drag carries a bare id with no "crew:" prefix, so it won't match.
    const roleMatch = raw.match(/^crew:[^:]*:(.+)$/);
    const roleName = roleMatch ? roleMatch[1] : '';
    if (roleName) {
      const next = teamGroups.map((t) => ({
        ...t,
        roles: t.roles.filter((rn) => rn !== roleName),
        leader: t.leader === roleName && t.id !== targetTeamId ? undefined : t.leader,
      }));
      const target = next.find((t) => t.id === targetTeamId);
      if (!target) { dragTeamId = null; return; }
      if (!target.roles.includes(roleName)) target.roles.push(roleName);
      await saveTeams(next);
      dragTeamId = null;
      return;
    }
    const sourceId = dragTeamId;
    dragTeamId = null;
    if (!sourceId || sourceId === targetTeamId) return;
    const next: TeamGroup[] = [...teamGroups];
    const fromIdx = next.findIndex((t) => t.id === sourceId);
    const toIdx = next.findIndex((t) => t.id === targetTeamId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await saveTeams(next);
  }
  function onTeamDragEnd() {
    dragTeamId = null;
    dragOverTeamId = null;
  }

  // ---- Team inline editor ----
  let editingTeamId: string | null = $state(null);
  let editName = $state('');
  let editIsolated = $state(false);
  let editProjectId = $state('');

  function openTeamEditor(teamId: string) {
    const team = teamGroups.find((t) => t.id === teamId);
    if (!team) return;
    editingTeamId = teamId;
    editName = team.name;
    editIsolated = team.isolated === true;
    editProjectId = team.activeProjectId || '';
  }
  function closeTeamEditor() { editingTeamId = null; }
  async function saveTeamEdit() {
    if (!editingTeamId) return;
    const next = teamGroups.map((t) =>
      t.id === editingTeamId
        ? { ...t, name: editName.trim() || t.name, isolated: editIsolated, activeProjectId: editProjectId || t.activeProjectId }
        : t,
    );
    await saveTeams(next);
    editingTeamId = null;
  }

  // ---- Quick create team ----
  let showNewTeamInput = $state(false);
  let newTeamName = $state('');
  async function createQuickTeam() {
    const name = newTeamName.trim();
    if (!name) { showNewTeamInput = false; return; }
    if (teamGroups.some((t) => t.name === name)) { showNewTeamInput = false; return; }
    await saveTeams([...teamGroups, { id: crypto.randomUUID(), name, roles: [], description: '' }]);
    newTeamName = '';
    showNewTeamInput = false;
  }

</script>

<!-- No root wrapper: component mounts INTO the existing
     `<div id="agent-list">` in sidepanel.html so the external CSS
     (#agent-list flex/scroll rules + wide/collapsed variants) keeps
     applying byte-for-byte. Wrapping with a mount div breaks the flex
     chain between #agent-sidebar (flex column) and #agent-list
     (flex:1 + overflow-y:auto) — see crew-dev's a63223e postmortem. -->

<!-- Group header snippet — one DRY source for team / tag / ephemeral /
     shells headers. Click + Enter/Space toggle the collapse store. -->
{#snippet groupHeader(key: string, label: string, count: number, projectName?: string)}
  {@const teamId = teamIdFromKey(key)}
  {@const isTeam = !!teamId}
  {#if isTeam && editingTeamId === teamId}
    <div class="team-card editing" data-group-key={key}>
      <input class="team-edit-name" type="text" bind:value={editName} placeholder="Team name">
      {#if sharedProjects.length > 0}
        <div class="team-edit-row">
          <label for="team-edit-project">Project</label>
          <select id="team-edit-project" bind:value={editProjectId}>
            {#each sharedProjects as p (p.id)}
              <option value={p.id}>{p.name}</option>
            {/each}
          </select>
        </div>
      {/if}
      <div class="team-edit-row">
        <label><input type="checkbox" bind:checked={editIsolated}> Isolated</label>
      </div>
      <div class="team-edit-btns">
        <button type="button" onclick={saveTeamEdit}>Save</button>
        <button type="button" onclick={closeTeamEditor}>Cancel</button>
      </div>
    </div>
  {:else}
    <div
      class="sidebar-group-header hover-surface"
      class:team-card={isTeam}
      class:collapsed={isCollapsed(key)}
      class:draggable={!!teamId}
      class:dragging={teamId && dragTeamId === teamId}
      class:drag-over={teamId && dragOverTeamId === teamId}
      data-group-key={key}
      draggable={!!teamId}
      onclick={() => toggleGroup(key)}
      role="button"
      tabindex="0"
      onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') toggleGroup(key); }}
      ondragstart={teamId ? (e) => onTeamDragStart(e, teamId) : undefined}
      ondragend={teamId ? onTeamDragEnd : undefined}
    >
      <div class="team-card-row">
        <span class="sidebar-group-caret">{isCollapsed(key) ? '▸' : '▾'}</span>
        <span class="sidebar-group-label">{label}</span>
        <span class="sidebar-group-count">{count}</span>
        {#if _teamsTick >= 0 && isTeamIsolated(teamId)}<span class="sidebar-group-isolated" title={$strings.tooltip.isolatedTeam}>🔒</span>{/if}
        {#if isTeam}
          <button class="team-edit-btn" type="button" title="Team docs" onclick={(e) => { e.stopPropagation(); openTeamDocs(teamId!); }}>📄</button>
          <button class="team-edit-btn" type="button" title="Edit team" onclick={(e) => { e.stopPropagation(); openTeamEditor(teamId!); }}>✏️</button>
        {/if}
      </div>
      {#if projectName}
        <div
          class="team-card-desc team-card-project"
          title="Open project docs"
          onclick={(e) => { e.stopPropagation(); openTeamDocs(teamId!); }}
        >📁 {projectName}</div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet agentList(items: TerminalInstance[])}
  <!-- Pass live TerminalInstance reference. Child reads `inst.*` via a
       tick-anchored `$derived` snapshot so field mutations propagate
       without us having to clone. Cloning would break mutation paths
       like setTermInGrid(inst, checked) which mutate inst.inGrid
       in-place on the live object.
       items is deduped by inst.id at render time as belt-and-suspenders
       against any state path that double-pushes the same instance into
       a bucket — the resulting `(inst.id)` collision is what trips the
       Svelte each_key_duplicate at boot. -->
  {#each Array.from(new Map(items.map((i) => [i.id, i])).values()) as inst (inst.id)}
    <AgentCard {inst} />
  {/each}
{/snippet}

{#each view.teamList as group (group.key)}
  {@const tid = teamIdFromKey(group.key)}
  <div
    class="team-dropzone"
    ondragover={tid ? (e) => onTeamDragOver(e, tid) : undefined}
    ondragleave={tid ? (e) => onTeamDragLeave(e, tid) : undefined}
    ondrop={tid ? (e) => onTeamDrop(e, tid) : undefined}
  >
    {#if showHeaders}{@render groupHeader(group.key, group.label, group.items.length, group.projectName)}{/if}
    {#if !isCollapsed(group.key)}
      {#if group.items.length === 0}
        <div class="team-empty" role="note" title={$strings.tooltip.teamEmptyHint}>
          {$strings.tooltip.teamEmptyHint}
        </div>
      {:else}
        {@render agentList(group.items)}
      {/if}
    {/if}
  </div>
{/each}

{#each view.tagList as group (group.key)}
  {#if showHeaders}{@render groupHeader(group.key, group.label, group.items.length)}{/if}
  {#if !isCollapsed(group.key)}{@render agentList(group.items)}{/if}
{/each}

{#if view.ephemeral.length > 0}
  {#if showHeaders}{@render groupHeader('ephemeral', 'Ephemeral', view.ephemeral.length)}{/if}
  {#if !isCollapsed('ephemeral')}{@render agentList(view.ephemeral)}{/if}
{/if}

{#if view.shells.length > 0}
  {#if showHeaders}{@render groupHeader('shells', 'Shells', view.shells.length)}{/if}
  {#if !isCollapsed('shells')}{@render agentList(view.shells)}{/if}
{/if}

{#if showNewTeamInput}
  <div class="team-quick-create">
    <input type="text" bind:value={newTeamName} placeholder="Team name…" onkeydown={(e) => { if (e.key === 'Enter') createQuickTeam(); if (e.key === 'Escape') showNewTeamInput = false; }}>
    <button type="button" onclick={createQuickTeam}>✓</button>
    <button type="button" onclick={() => showNewTeamInput = false}>✗</button>
  </div>
{/if}
<button class="team-add-btn" type="button" onclick={() => showNewTeamInput = true}>+ Team</button>

<!-- Floating context menus (document.body level via ContextMenu's
     position:fixed). Singletons — only one instance ever opens at a
     time, coordinated by menuState. -->
<CardMenu />
