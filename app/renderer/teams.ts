// Custom team groups — user-defined buckets that bundle an arbitrary set
// of role names into one sidebar group (e.g. "Alpha Squad" = manager +
// frontend + backend). Overrides the default tag-based grouping: if a
// role belongs to a custom team, its terminals render under that team's
// header rather than its tag's.
//
// Storage: chrome.storage.local key 'teamGroups' = TeamGroup[]
// Change notification: window event 'team-groups-changed' with the new list.

export interface TeamLink {
  label: string;
  url: string;
}

// Docs live on a project (not the team) so a team starting a new project
// keeps prior projects' records readable.
export interface TeamProject {
  id: string;
  name: string;
  createdAt: number;
  notes?: string;
  links?: TeamLink[];
  files?: string[];
}

export interface TeamGroup {
  id: string;
  name: string;
  roles: string[]; // role names included in this team
  leader?: string; // role name marked as team leader (visual only)
  isolated?: boolean; // when true, get_peers only shows same-team peers
  description?: string; // free-form project context shown in sidebar header
  activeProjectId?: string;
  notes?: string;
  links?: TeamLink[];
  files?: string[];
}

// Projects are a shared pool: one project can be assigned to many teams.
export function teamProject(team: TeamGroup): TeamProject | undefined {
  return sharedProjects.find((p) => p.id === team.activeProjectId);
}

export function activeProject(team: TeamGroup): TeamProject {
  let p = teamProject(team);
  if (!p) {
    p = { id: crypto.randomUUID(), name: 'Current', createdAt: Date.now() };
    sharedProjects = [...sharedProjects, p];
    void chrome.storage.local.set({ [PROJECTS_KEY]: sharedProjects });
    team.activeProjectId = p.id;
  }
  return p;
}

const KEY = 'teamGroups';
const TAG_LEADER_KEY = 'tagLeaders';
const PROJECTS_KEY = 'teamProjects';

export let teamGroups: TeamGroup[] = [];
export let sharedProjects: TeamProject[] = [];
// Maps tag name → role name marked as leader for that tag-group. Lets users
// set a leader without creating a full TeamGroup entity — the sidebar's
// default tag-based grouping is a "team" too, just implicit.
export let tagLeaders: Record<string, string> = {};

export async function saveProjects(next: TeamProject[]): Promise<void> {
  sharedProjects = next;
  await chrome.storage.local.set({ [PROJECTS_KEY]: next });
  window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
}

export async function loadTeams(): Promise<TeamGroup[]> {
  const r = await chrome.storage.local.get([KEY, TAG_LEADER_KEY, PROJECTS_KEY]);
  teamGroups = (r[KEY] as TeamGroup[]) || [];
  tagLeaders = (r[TAG_LEADER_KEY] as Record<string, string>) || {};
  sharedProjects = (r[PROJECTS_KEY] as TeamProject[]) || [];
  await migrateProjectsToShared();
  return teamGroups;
}

// Fold legacy per-team `projects` and flat notes/links/files into the shared
// pool so existing data survives the team→shared-project model change.
async function migrateProjectsToShared(): Promise<void> {
  let touchedTeams = false;
  let touchedProjects = false;
  for (const t of teamGroups) {
    const legacy = (t as TeamGroup & { projects?: TeamProject[] }).projects;
    if (Array.isArray(legacy)) {
      for (const p of legacy) {
        if (!sharedProjects.some((x) => x.id === p.id)) { sharedProjects.push(p); touchedProjects = true; }
      }
      if (!t.activeProjectId && legacy.length) t.activeProjectId = legacy[0].id;
      delete (t as TeamGroup & { projects?: TeamProject[] }).projects;
      touchedTeams = true;
    }
    if (t.notes || t.links?.length || t.files?.length) {
      const p: TeamProject = { id: crypto.randomUUID(), name: 'Default', createdAt: Date.now(), notes: t.notes, links: t.links, files: t.files };
      sharedProjects.push(p);
      t.activeProjectId = p.id;
      delete t.notes; delete t.links; delete t.files;
      touchedTeams = true; touchedProjects = true;
    }
  }
  if (touchedProjects) await chrome.storage.local.set({ [PROJECTS_KEY]: sharedProjects });
  if (touchedTeams) await chrome.storage.local.set({ [KEY]: teamGroups });
}

export async function saveTeams(next: TeamGroup[]): Promise<void> {
  teamGroups = next;
  await chrome.storage.local.set({ [KEY]: next });
  window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: next }));
}

export async function saveTagLeaders(next: Record<string, string>): Promise<void> {
  tagLeaders = next;
  await chrome.storage.local.set({ [TAG_LEADER_KEY]: next });
  window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
}

// tag → team migration. V1 (2026-04-30) folded existing role.tag values
// into TeamGroups when the two concepts merged in the UI. V2 (2026-05-10)
// re-runs the same fold for roles added after V1 completed, because V1
// flipped its flag on first boot and skipped everything created later —
// leaving some roles visible in the sidebar (via the role.tag fallback in
// renderRoleList) but absent from the Settings Teams panel.
//
// V2 is additive and idempotent:
//   - skips roles that already belong to some TeamGroup (preserves hand-
//     built memberships like CHEAP_TEAM),
//   - adds any role-with-tag-but-no-team to the team matching its tag,
//     creating the team if missing.
//
// V1's flag key stays set so the legacy pass doesn't re-run; V2's flag
// gates V2 specifically.
const TAG_MIGRATED_V2_KEY = 'teamsTagMigrationV2Done';
const ROLES_KEY = 'agentRoles';

async function migrateTagsToTeamsV2(): Promise<void> {
  const flag = await chrome.storage.local.get(TAG_MIGRATED_V2_KEY);
  if (flag[TAG_MIGRATED_V2_KEY] === true) return;

  const roleStore = await chrome.storage.local.get(ROLES_KEY);
  const roles: Array<{ role: string; tag?: string }> = roleStore[ROLES_KEY] || [];
  if (!roles.length) {
    await chrome.storage.local.set({ [TAG_MIGRATED_V2_KEY]: true });
    return;
  }

  // Ensure teamGroups + tagLeaders are in memory before we mutate.
  await loadTeams();

  // Which roles are already in some team — do NOT touch those, their tag
  // is irrelevant for grouping purposes.
  const inSomeTeam = new Set<string>();
  for (const t of teamGroups) for (const r of t.roles) inSomeTeam.add(r);

  const byName = new Map<string, TeamGroup>();
  for (const t of teamGroups) byName.set(t.name, t);

  let touched = false;
  for (const r of roles) {
    if (inSomeTeam.has(r.role)) continue;
    const tag = (r.tag || '').trim();
    if (!tag) continue;
    let team = byName.get(tag);
    if (!team) {
      team = { id: crypto.randomUUID(), name: tag, roles: [] };
      teamGroups.push(team);
      byName.set(tag, team);
      touched = true;
    }
    if (!team.roles.includes(r.role)) {
      team.roles.push(r.role);
      touched = true;
    }
    if (tagLeaders[tag] === r.role && team.leader !== r.role) {
      team.leader = r.role;
      touched = true;
    }
  }

  if (touched) {
    await chrome.storage.local.set({ [KEY]: teamGroups });
  }
  await chrome.storage.local.set({ [TAG_MIGRATED_V2_KEY]: true });
  console.log(`[teams] tag→team migration V2 done (roles=${roles.length}, touched=${touched})`);
}

// Boot: run migration (one-shot) then load + fan out. Fire
// team-groups-changed AFTER the initial load so subscribers (msglog
// dropdown, sidebar) that latched onto an empty teamGroups at module-init
// time repaint themselves with the persisted data.
migrateTagsToTeamsV2()
  .catch((e) => console.warn('[teams] migration failed:', e))
  .then(() => loadTeams())
  .then(() => {
    window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
  });
chrome.storage.onChanged.addListener((changes) => {
  if (changes[KEY]) {
    teamGroups = (changes[KEY].newValue as TeamGroup[]) || [];
    window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
  }
  if (changes[TAG_LEADER_KEY]) {
    tagLeaders = (changes[TAG_LEADER_KEY].newValue as Record<string, string>) || {};
    window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
  }
  if (changes[PROJECTS_KEY]) {
    sharedProjects = (changes[PROJECTS_KEY].newValue as TeamProject[]) || [];
    window.dispatchEvent(new CustomEvent('team-groups-changed', { detail: teamGroups }));
  }
});

// Lookup helper: which team (if any) does this role belong to?
export function teamForRole(role: string): TeamGroup | null {
  if (!role) return null;
  return teamGroups.find((t) => t.roles.includes(role)) || null;
}

// Teams carry no color of their own, so assign an accent by the team's
// position in the list. Hashing the id into an 8-colour palette collided
// badly (birthday problem) — with a handful of teams, most shared a hue.
// Position-based keeps the first 8 teams visually distinct; it only
// repeats after the palette is exhausted. The palette is picked to stay
// legible on the dark grid background.
const TEAM_PALETTE = [
  '#4a9d7f', '#d98a4a', '#6a8cd9', '#c05a8f',
  '#a97fd9', '#4aa9c0', '#c0b04a', '#8f9d4a',
];
export function teamColor(team: TeamGroup): string {
  const idx = teamGroups.findIndex((t) => t.id === team.id);
  return TEAM_PALETTE[(idx >= 0 ? idx : 0) % TEAM_PALETTE.length];
}

// Return the leader label for a tag-based sidebar group.
export function leaderForTag(tag: string): string | undefined {
  if (!tag) return undefined;
  return tagLeaders[tag];
}
