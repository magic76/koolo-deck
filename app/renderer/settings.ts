// Settings — thin shim for un-migrated consumers + external-trigger
// wiring. The Settings panel itself lives as a Svelte island at
// app/renderer/islands/settings/ (feat/renderer-svelte, s8); this file
// owns only:
//
//   * Re-exports of RoleConfig / loadAgentRoles / saveAgentRoles /
//     effectiveSystemContext / applyInitialOfficeButtonVisibility so
//     roles.ts / mood.ts / memory-viewer.ts keep compiling until they
//     migrate. When those migrate, the shim goes.
//
//   * initSettings() — wires the sidebar gear + companion gear buttons
//     to the settings-view visibility toggle. The old 900-line
//     initSettings body (per-input wireups, Telegram / extension /
//     statusline / memory-scan / browser-origin forms) is now inside
//     the Svelte island.
//
//   * initTeamsSection() — still imperative DOM against #teams-list in
//     the Roles view, not the Settings view. Kept as-is because it's a
//     Roles concern that historically lived here; migrates with the
//     Roles view in a future step.

import { loadAgentRoles, saveAgentRoles } from './islands/settings/store.js';
import { teamGroups, saveTeams, type TeamGroup } from './teams.js';

export type { RoleConfig } from './islands/settings/store.js';
export {
  loadAgentRoles,
  saveAgentRoles,
  effectiveSystemContext,
  applyInitialOfficeButtonVisibility,
} from './islands/settings/store.js';

// ---- External trigger wiring --------------------------------------------

let settingsOpen = false;

function openSettings(): void {
  const settingsView = document.getElementById('settings-view');
  const terminalView = document.getElementById('terminal-view');
  if (!settingsView) return;
  settingsOpen = true;
  terminalView?.classList.add('hidden');
  settingsView.classList.remove('hidden');
}

function closeSettings(): void {
  const settingsView = document.getElementById('settings-view');
  const terminalView = document.getElementById('terminal-view');
  if (!settingsView) return;
  settingsOpen = false;
  settingsView.classList.add('hidden');
  // Also close sub-views that live under the settings flow.
  document.getElementById('roles-view')?.classList.add('hidden');
  terminalView?.classList.remove('hidden');
}

function toggleSettings(): void {
  if (settingsOpen) closeSettings();
  else openSettings();
}

export function initSettings(): void {
  document.getElementById('btn-settings')?.addEventListener('click', toggleSettings);
  // Back button inside the settings header — rendered by the Svelte
  // island but wired here so the island doesn't need to reach out to
  // other views it doesn't own.
  document.getElementById('btn-settings-back')?.addEventListener('click', closeSettings);
}

// ---- Teams section (Roles view — imperative DOM, not yet migrated) ------

export function initTeamsSection(): void {
  const listEl = document.getElementById('teams-list');
  const btnAdd = document.getElementById('btn-team-add');
  if (!listEl || !btnAdd) return;

  async function render() {
    const roles = await loadAgentRoles();
    listEl!.innerHTML = '';
    if (teamGroups.length === 0) {
      listEl!.innerHTML = '<div style="font-size:11px;color:#666;padding:6px 0">No teams yet — click "+ New Team" to create one.</div>';
      return;
    }
    for (const team of teamGroups) {
      const row = document.createElement('div');
      row.className = 'team-row';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'team-name-label';
      nameSpan.textContent = team.name;
      if (team.leader) {
        const leaderBadge = document.createElement('span');
        leaderBadge.className = 'team-leader-badge';
        leaderBadge.textContent = ` 👑 ${team.leader}`;
        nameSpan.appendChild(leaderBadge);
      }

      const rename = document.createElement('button');
      rename.className = 'team-rename';
      rename.textContent = '✏️';
      rename.title = 'Rename team';
      rename.addEventListener('click', async () => {
        const { domPrompt } = await import('./dom-prompt.js');
        const next = await domPrompt('Rename team', team.name);
        if (!next || next === team.name) return;
        team.name = next;
        await saveTeams([...teamGroups]);
        render();
      });

      const chips = document.createElement('div');
      chips.className = 'team-chips';
      for (const roleName of team.roles) {
        const chip = document.createElement('span');
        chip.className = 'team-chip' + (team.leader === roleName ? ' is-leader' : '');
        const label = document.createElement('span');
        label.textContent = (team.leader === roleName ? '👑 ' : '') + roleName;
        chip.appendChild(label);

        const x = document.createElement('button');
        x.textContent = '×';
        x.title = 'Remove from team';
        x.addEventListener('click', async () => {
          team.roles = team.roles.filter((r) => r !== roleName);
          if (team.leader === roleName) team.leader = undefined;
          await saveTeams([...teamGroups]);
          render();
        });
        chip.appendChild(x);
        chips.appendChild(chip);
      }

      const select = document.createElement('select');
      select.className = 'team-role-picker';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = '+ Add role…';
      select.appendChild(ph);
      const inOtherTeam = new Set(
        teamGroups.flatMap((t: TeamGroup) => (t.id === team.id ? [] : t.roles)),
      );
      for (const r of roles) {
        if (team.roles.includes(r.role)) continue;
        if (inOtherTeam.has(r.role)) continue;
        const opt = document.createElement('option');
        opt.value = r.role;
        opt.textContent = r.role;
        select.appendChild(opt);
      }
      select.addEventListener('change', async () => {
        if (!select.value) return;
        team.roles.push(select.value);
        await saveTeams([...teamGroups]);
        render();
      });

      const del = document.createElement('button');
      del.className = 'team-delete';
      del.textContent = '🗑';
      del.title = 'Delete team';
      del.addEventListener('click', async () => {
        const memberCount = team.roles.length;
        const msg = memberCount
          ? `Delete team "${team.name}"?\n\n${memberCount} role(s) will be released back to the default grouping (their own tag bucket in the sidebar).`
          : `Delete team "${team.name}"?`;
        if (!confirm(msg)) return;
        await saveTeams(teamGroups.filter((t: TeamGroup) => t.id !== team.id));
        render();
      });

      const isolatedRow = document.createElement('label');
      isolatedRow.className = 'team-isolated-row';
      const isolatedCb = document.createElement('input');
      isolatedCb.type = 'checkbox';
      isolatedCb.checked = team.isolated === true;
      isolatedCb.addEventListener('change', async () => {
        team.isolated = isolatedCb.checked;
        await saveTeams([...teamGroups]);
      });
      isolatedRow.append(isolatedCb, document.createTextNode(' Isolated — agents only see same-team peers'));

      const header = document.createElement('div');
      header.className = 'team-row-header';
      header.append(nameSpan, rename, del);

      row.append(isolatedRow, header, chips, select);
      listEl!.appendChild(row);
    }
  }

  btnAdd.addEventListener('click', async () => {
    const team: TeamGroup = { id: crypto.randomUUID(), name: 'New Team', roles: [] };
    await saveTeams([...teamGroups, team]);
    render();
  });

  window.addEventListener('team-groups-changed', render);
  render();
}
