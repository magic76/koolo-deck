<!--
  Filter bar — type chips (All / Reply / Handoff / Broadcast) + team
  dropdown + inline search + clear button. Writes to typeFilter, teamFilter,
  participantFilter, and kindFilter (reset-only) stores; the `visible`
  derived store recomputes automatically.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { teamGroups } from '../../teams';
  import {
    participantFilter, teamFilter, roleCache,
    kindFilter, typeFilter,
    type MsgKind, type TypeFilter,
  } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let searchText = $state('');

  let teamOptsTick = $state(0);
  function rebuildOpts(): void { teamOptsTick += 1; }
  onMount(() => {
    window.addEventListener('team-groups-changed', rebuildOpts);
    return () => window.removeEventListener('team-groups-changed', rebuildOpts);
  });

  const teamOptions = $derived.by(() => {
    void teamOptsTick;
    const roles = $roleCache;
    const covered = new Set<string>();
    for (const t of teamGroups) for (const r of t.roles) covered.add(r);
    const tags = new Set<string>();
    for (const r of roles) {
      if (!r.tag) continue;
      if (covered.has(r.role)) continue;
      tags.add(r.tag);
    }
    return {
      teams: [...teamGroups],
      tags: [...tags].sort(),
    };
  });

  function onInput(e: Event): void {
    const v = (e.target as HTMLInputElement).value;
    searchText = v;
    const tokens = v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    participantFilter.set(tokens);
  }

  function onClear(): void {
    searchText = '';
    participantFilter.set([]);
    teamFilter.set('');
    kindFilter.set(['message', 'handoff', 'report']);
    typeFilter.set('all');
  }

  const TYPE_LIST = $derived<{ id: TypeFilter; label: string; dot: string }[]>([
    { id: 'all', label: s.msglog.typeAll, dot: '#8b94a6' },
    { id: 'reply', label: s.msglog.typeReply, dot: '#4ec9b0' },
    { id: 'handoff', label: s.msglog.typeHandoff, dot: '#4a90e2' },
    { id: 'broadcast', label: s.msglog.typeBroadcast, dot: '#f0a848' },
  ]);

  function setType(t: TypeFilter): void {
    typeFilter.set(t);
  }
</script>

<div class="msglog-filter-bar">
  <select
    class="msglog-team-sel"
    title={s.msglog.filterByTeamTitle}
    value={$teamFilter}
    onchange={(e) => teamFilter.set((e.target as HTMLSelectElement).value)}
    onpointerdown={(e) => e.stopPropagation()}
  >
    <option value="">{s.msglog.typeAll}</option>
    {#each teamOptions.teams as t (t.id)}
      <option value="team:{t.id}">{t.name}</option>
    {/each}
    {#each teamOptions.tags as tag (tag)}
      <option value="tag:{tag}">{tag}</option>
    {/each}
  </select>
  {#each TYPE_LIST as t (t.id)}
    <button
      type="button"
      class="msglog-type-chip chip-{t.id}"
      class:active={$typeFilter === t.id}
      title={s.msglog.filterByTypeTitle(t.label.toLowerCase())}
      onclick={() => setType(t.id)}
      onpointerdown={(e) => e.stopPropagation()}
    ><span class="dot" style="background: {t.dot};"></span>{t.label}</button>
  {/each}
  <input
    type="text"
    class="msglog-search"
    placeholder={s.msglog.searchPlaceholder}
    title="Case-insensitive substring match against role names (from/to) OR message body. Comma-separated terms: all terms must match somewhere."
    value={searchText}
    oninput={onInput}
    onpointerdown={(e) => e.stopPropagation()}
  />
  <button
    type="button"
    class="msglog-clear"
    title={s.msglog.clearFilterTitle}
    onclick={onClear}
  >×</button>
</div>

<style>
  .msglog-filter-bar {
    display: flex;
    gap: 6px;
    padding: 8px 10px;
    background: var(--bg-elev-1);
    border-bottom: 1px solid color-mix(in srgb, var(--fg) 5%, transparent);
    align-items: center;
    flex-wrap: wrap;
  }
  .msglog-team-sel {
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 12px;
    font-size: 10px;
    padding: 3px 8px;
    font-family: inherit;
    cursor: pointer;
    max-width: 100px;
  }
  .msglog-team-sel:focus {
    outline: none;
    border-color: rgba(74, 144, 226, 0.3);
  }
  .msglog-type-chip {
    font-size: 10px;
    padding: 3px 8px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--fg) 5%, transparent);
    border: 1px solid var(--border);
    color: var(--fg-muted);
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s, color 0.15s;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    font-family: inherit;
  }
  .msglog-type-chip:hover {
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    color: var(--fg);
  }
  .msglog-type-chip.active {
    background: rgba(74, 144, 226, 0.15);
    border-color: rgba(74, 144, 226, 0.4);
    color: var(--accent);
  }
  .msglog-type-chip .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .msglog-search {
    flex: 1;
    min-width: 120px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 3px 10px 3px 26px;
    color: var(--fg);
    font-size: 10px;
    font-family: inherit;
    outline: none;
    background-image: url('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 16 16" fill="none"><circle cx="7" cy="7" r="5" stroke="%238b94a6" stroke-width="1.5"/><path d="M11 11l3 3" stroke="%238b94a6" stroke-width="1.5" stroke-linecap="round"/></svg>');
    background-repeat: no-repeat;
    background-position: 8px center;
  }
  .msglog-search:focus {
    border-color: rgba(74, 144, 226, 0.3);
  }
  .msglog-search::placeholder {
    color: var(--fg-faint);
  }
  .msglog-clear {
    background: transparent;
    color: var(--fg-faint);
    border: none;
    padding: 2px 6px;
    cursor: pointer;
    font-size: 14px;
    border-radius: 3px;
  }
  .msglog-clear:hover {
    color: var(--fg);
  }
</style>
