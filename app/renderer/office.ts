// Office — a pixel-art room where you can watch the agents interact.
// Each terminal with a sprite is placed in a fixed slot based on its role tag.
// Agents display the same state animations as the sidebar (walk / sit / etc.),
// and dispatch events trigger a visible "walk over" mini-animation in-room.

import { terminals, activeTermId, switchTerminal } from './terminal.js';
import { teamGroups, teamForRole } from './teams.js';
import { titleOf } from './mood.js';

// ---------- Slot layout ----------
//
// Room is 320×260. Sprites are 32×64. Y positions put feet on desk baseline.
// Slots are assigned by agent tag; fill order within each tag group is by
// terminal.id so the same agent stays in the same seat as others come and go.

type Slot = { x: number; y: number; desk: { x: number; y: number; w: number; h: number } | null };

// Room is 300×240. Sprites are 32w × 64h, feet at y+64.
// Coffee machine + plant are wall-mounted (top corners), so leader slots
// are slightly indented and worker slots shift right to leave a coffee
// approach lane on the left.
const MANAGER_SLOT: Slot = {
  x: 134, y: 22,
  desk: { x: 120, y: 74, w: 60, h: 14 },
};

const LEADER_SLOTS: Slot[] = [
  { x: 58,  y: 98, desk: { x: 48,  y: 150, w: 52, h: 14 } },
  { x: 210, y: 98, desk: { x: 200, y: 150, w: 52, h: 14 } },
];

// Worker slots are generated on demand so the room grows downward as
// teams scale past the original 4-desk cap. Each row is 4 desks wide
// with the same column geometry as row 1; row N>1 is offset by
// WORKER_ROW_HEIGHT so desks don't overlap.
const WORKER_ROW_1: Slot[] = [
  { x: 36,  y: 166, desk: { x: 28,  y: 218, w: 48, h: 14 } },
  { x: 104, y: 166, desk: { x: 96,  y: 218, w: 48, h: 14 } },
  { x: 172, y: 166, desk: { x: 164, y: 218, w: 48, h: 14 } },
  { x: 240, y: 166, desk: { x: 232, y: 218, w: 48, h: 14 } },
];
// Vertical stride between successive worker rows. Picked from the
// existing leader→worker gap so new rows feel visually consistent
// (sprite height 64 + desk height 14 leaves a 2px gutter — matching
// the row-0→row-1 spacing exactly).
const WORKER_ROW_HEIGHT = 68;
const WORKERS_PER_ROW = WORKER_ROW_1.length;

function buildWorkerSlots(count: number): Slot[] {
  if (count <= WORKERS_PER_ROW) return WORKER_ROW_1.slice(0, count);
  const out: Slot[] = [...WORKER_ROW_1];
  let row = 1;
  while (out.length < count) {
    const dy = row * WORKER_ROW_HEIGHT;
    for (const s of WORKER_ROW_1) {
      if (out.length >= count) break;
      out.push({
        x: s.x,
        y: s.y + dy,
        desk: s.desk ? { ...s.desk, y: s.desk.y + dy } : null,
      });
    }
    row += 1;
  }
  return out;
}

// Minimum room height matches the original fixed value so small teams
// render identically. Larger teams push the room taller.
const BASE_ROOM_HEIGHT = 240;
// Above which height the room starts scrolling rather than growing
// the modal unboundedly. Keeps the floating panel from overflowing
// the viewport when someone has 30+ agents in one tab.
const MAX_ROOM_HEIGHT = 520;

// ---------- Room fixtures ----------
//
// Fixed positions inside the room that agents can walk to for ambient actions.
// Coordinates are where the agent's top-left should land when they arrive.
// Coffee spot: agent stands directly in front of the wall-mounted coffee
// machine (#office-coffee is at CSS left:4, top:20, 22×30). Previously this
// was y=98 (leader row level), which made the character stop in the middle
// of the room instead of at the fixture. y=26 puts the sprite's upper half
// overlapping the machine, so the character appears to be reaching up for it.
const COFFEE_SPOT = { x: 12, y: 26 };
// Plant spot: mirrors coffee on the right wall (#office-plant is at CSS
// right:4, top:20). Room is 300 wide, plant is 22px wide, so plant x≈274.
// Sprite 32px → place at x=252 so right edge ends right next to plant.
const PLANT_SPOT = { x: 252, y: 26 };
const CLOCK_UPDATE_MS = 30_000;           // refresh the clock text every 30s
const ROOM_W = 300;                       // pixel width of the office room
const SPRITE_W = 32;                      // sprite frame width
const APPROACH_GAP = 36;                  // gap between characters when standing next to each other

// Compute a position next to `target` (not overlapping). Approach from the
// side of `source` so the visitor enters from the "natural" direction, and
// clamp into the room.
function approachSpot(source: { x: number }, target: { x: number; y: number }): { x: number; y: number } {
  const fromLeft = source.x < target.x;
  let x = fromLeft ? target.x - APPROACH_GAP : target.x + APPROACH_GAP;
  // Clamp — if that side doesn't fit, flip
  if (x < 0 || x > ROOM_W - SPRITE_W) {
    x = fromLeft ? target.x + APPROACH_GAP : target.x - APPROACH_GAP;
  }
  // Final clamp in case target is itself near the edge
  x = Math.max(0, Math.min(ROOM_W - SPRITE_W, x));
  return { x, y: target.y };
}

// ---------- State ----------

let officeOpen = false;
let officeTick: number | null = null;
let clockTick: number | null = null;
// Stable mapping from termId → assigned Slot (computed once per open) so the
// agent doesn't jump around every render.
const slotAssignments = new Map<number, Slot>();

// Current room tab — '' means "All", otherwise a team.id. Persisted so the
// office reopens to the same view. Sentinel 'none' means "unassigned roles".
const ROOM_KEY = 'officeRoom';
let currentRoomKey: string = '';
try { currentRoomKey = localStorage.getItem(ROOM_KEY) || ''; } catch { /* ignore */ }
// Roles cache (same as terminal.ts) so we know each role's tag/sprite.
let availableRoles: any[] = [];
chrome.storage.local.get('agentRoles', (r) => { availableRoles = r.agentRoles || []; });
window.addEventListener('agent-roles-changed', ((e: CustomEvent) => {
  availableRoles = e.detail || [];
  if (officeOpen) renderOffice();
}) as EventListener);

function getRoleConfig(roleName: string): any | null {
  return availableRoles.find((r) => r.role === roleName) || null;
}

// ---------- Slot assignment ----------

// Does this terminal belong in the currently selected room?
// Room keys:
//   ''             = All
//   'team:<id>'    = a specific TeamGroup
//   'tag:<name>'   = agents with this tag that aren't in any TeamGroup
function inCurrentRoom(inst: { role: string }): boolean {
  if (!currentRoomKey) return true;
  const team = teamForRole(inst.role);
  if (currentRoomKey.startsWith('team:')) {
    return team?.id === currentRoomKey.slice(5);
  }
  if (currentRoomKey.startsWith('tag:')) {
    if (team) return false; // team takes precedence
    const cfg = getRoleConfig(inst.role);
    return (cfg?.tag || '').trim() === currentRoomKey.slice(4);
  }
  return true;
}

function assignSlots() {
  slotAssignments.clear();
  const sorted = Array.from(terminals.values()).sort((a, b) => a.id - b.id);

  // Pass 1: count worker-bound agents in the current room so we can
  // size the worker slot pool exactly — no fixed cap, no silent drops.
  // Manager + leader/reviewer take dedicated slots; everything else
  // goes into workers, which is where the row growth lives.
  let workerCount = 0;
  for (const inst of sorted) {
    if (!inst.role) continue;
    if (!inCurrentRoom(inst)) continue;
    const cfg = getRoleConfig(inst.role);
    const tag = cfg?.tag || '';
    const isManager = inst.role === 'manager' || tag === 'manager';
    const isLeader = tag === 'leader' || tag === 'reviewer';
    if (!isManager && !isLeader) workerCount += 1;
  }

  const leaderQueue = [...LEADER_SLOTS];
  const workerQueue = buildWorkerSlots(workerCount + LEADER_SLOTS.length);
  // Reserve enough workers for leader-queue overflow too — leaders
  // that don't fit in the 2 leader slots spill into worker rows.
  let managerAssigned = false;

  for (const inst of sorted) {
    if (!inst.role) continue; // un-assigned terminals don't appear in the office
    if (!inCurrentRoom(inst)) continue; // filter by selected room tab
    const cfg = getRoleConfig(inst.role);
    const tag = cfg?.tag || '';
    let slot: Slot | undefined;
    if (!managerAssigned && (inst.role === 'manager' || tag === 'manager')) {
      slot = MANAGER_SLOT;
      managerAssigned = true;
    } else if (tag === 'leader' || tag === 'reviewer') {
      slot = leaderQueue.shift();
    } else {
      slot = workerQueue.shift();
    }
    // Overflow: stuff into any remaining slot (leader queue spilling
    // into workers, etc.). With the pre-counted worker pool this only
    // fires for leaders who had no leader slot left.
    if (!slot) slot = leaderQueue.shift() || workerQueue.shift();
    if (slot) slotAssignments.set(inst.id, slot);
  }
}

// ---------- Render ----------

function spriteBg(inst: any): string | null {
  const cfg = getRoleConfig(inst.role);
  if (!cfg?.sprite) return null;
  return `url('./assets/avatars/${cfg.sprite}.png')`;
}

function computeStateForInst(inst: any): 'working' | 'thinking' | 'idle' | 'done' | '' {
  // Mirrors computeAgentState logic in terminal.ts but tailored for rendering.
  if (inst.completedMarker) return 'done';
  if (!inst.wsConnected) return '';
  const now = Date.now();
  const sinceActivity = inst.lastActivityAt ? now - inst.lastActivityAt : Infinity;
  const hasTask = inst.taskStartedAt > inst.taskEndedAt
    && now - inst.taskStartedAt < 30 * 60 * 1000;
  if (hasTask) return sinceActivity < 5000 ? 'working' : 'thinking';
  if (sinceActivity < 5000) return 'working';
  if (sinceActivity < 30000) return 'thinking';
  return 'idle';
}

// Count how many sprite-bearing agents each room would hold. Used to:
//   1. decide which tabs to show (hide empty rooms)
//   2. display the count next to each tab label
// Room buckets mirror the sidebar: TeamGroup first, then role.tag, then none.
function countAgentsPerRoom(): {
  all: number;
  byTeam: Map<string, number>;
  byTag: Map<string, number>;
  untagged: number;
} {
  const counts = {
    all: 0,
    byTeam: new Map<string, number>(),
    byTag: new Map<string, number>(),
    untagged: 0,
  };
  for (const inst of terminals.values()) {
    if (!inst.role) continue;
    const cfg = getRoleConfig(inst.role);
    if (!cfg?.sprite) continue; // office only shows spriteful roles
    counts.all++;
    const team = teamForRole(inst.role);
    if (team) {
      counts.byTeam.set(team.id, (counts.byTeam.get(team.id) || 0) + 1);
      continue;
    }
    const tag = (cfg.tag || '').trim();
    if (tag) {
      counts.byTag.set(tag, (counts.byTag.get(tag) || 0) + 1);
    } else {
      counts.untagged++;
    }
  }
  return counts;
}

function renderRoomTabs() {
  let tabs = document.getElementById('office-tabs');
  const panel = document.getElementById('office-panel');
  const room = document.getElementById('office-room');
  if (!panel || !room) return;

  // Create tabs container lazily (HTML doesn't know about it).
  if (!tabs) {
    tabs = document.createElement('div');
    tabs.id = 'office-tabs';
    panel.insertBefore(tabs, room);
  }

  const counts = countAgentsPerRoom();
  tabs.innerHTML = '';

  // Collect visible rooms: "All" always shown, then each TeamGroup with
  // members, then each tag-based group, then optional "Untagged".
  type Entry = { key: string; label: string; count: number };
  const entries: Entry[] = [{ key: '', label: 'All', count: counts.all }];
  for (const t of teamGroups) {
    const c = counts.byTeam.get(t.id) || 0;
    if (c === 0) continue;
    entries.push({ key: `team:${t.id}`, label: t.name, count: c });
  }
  // Tag rooms, sorted alphabetically but 'manager' first (matches sidebar order).
  const tagNames = Array.from(counts.byTag.keys()).sort((a, b) => {
    if (a === 'manager') return -1;
    if (b === 'manager') return 1;
    return a.localeCompare(b);
  });
  for (const tag of tagNames) {
    entries.push({ key: `tag:${tag}`, label: tag, count: counts.byTag.get(tag)! });
  }
  if (counts.untagged > 0) {
    entries.push({ key: 'tag:', label: 'Untagged', count: counts.untagged });
  }

  // Only one room total → no point showing tabs (save vertical space).
  if (entries.length <= 1) return;

  for (const e of entries) {
    const btn = document.createElement('button');
    btn.className = 'office-tab' + (e.key === currentRoomKey ? ' active' : '');
    btn.textContent = `${e.label} (${e.count})`;
    btn.addEventListener('click', () => {
      if (currentRoomKey === e.key) return;
      currentRoomKey = e.key;
      try { localStorage.setItem(ROOM_KEY, currentRoomKey); } catch { /* ignore */ }
      renderOffice();
    });
    tabs.appendChild(btn);
  }
}

export function renderOffice() {
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;

  // If the currently selected room no longer has any members (team deleted,
  // last agent in that tag went offline), fall back to "All".
  const counts = countAgentsPerRoom();
  if (currentRoomKey.startsWith('team:')) {
    if ((counts.byTeam.get(currentRoomKey.slice(5)) || 0) === 0) currentRoomKey = '';
  } else if (currentRoomKey === 'tag:') {
    if (counts.untagged === 0) currentRoomKey = '';
  } else if (currentRoomKey.startsWith('tag:')) {
    if ((counts.byTag.get(currentRoomKey.slice(4)) || 0) === 0) currentRoomKey = '';
  }

  renderRoomTabs();
  assignSlots();

  // Grow the room to fit however many worker rows we ended up using.
  // Sprite bottom (y + 64) + desk height (14) + small 8px margin sets
  // the required height; capped at MAX_ROOM_HEIGHT beyond which the
  // room scrolls so the floating panel never overflows the viewport.
  const room = document.getElementById('office-room');
  if (room) {
    let maxBottom = BASE_ROOM_HEIGHT;
    for (const slot of slotAssignments.values()) {
      const spriteBottom = slot.y + 72;   // 64 sprite + 8 padding
      const deskBottom = slot.desk ? slot.desk.y + slot.desk.h + 8 : 0;
      maxBottom = Math.max(maxBottom, spriteBottom, deskBottom);
    }
    const needed = Math.min(maxBottom, MAX_ROOM_HEIGHT);
    room.style.height = `${needed}px`;
    room.style.overflowY = maxBottom > MAX_ROOM_HEIGHT ? 'auto' : 'hidden';
  }

  // Rebuild: keep existing nodes if the same termId is in the same slot,
  // otherwise remove + recreate. Simplest correctness: wipe & redraw.
  agentsLayer.innerHTML = '';

  // Render desks first (below characters in stacking)
  for (const [termId, slot] of slotAssignments) {
    if (!slot.desk) continue;
    const desk = document.createElement('div');
    desk.className = 'office-desk';
    desk.style.left = `${slot.desk.x}px`;
    desk.style.top = `${slot.desk.y}px`;
    desk.style.width = `${slot.desk.w}px`;
    desk.style.height = `${slot.desk.h}px`;
    agentsLayer.appendChild(desk);
  }

  // Render agents
  for (const [termId, slot] of slotAssignments) {
    const inst = terminals.get(termId);
    if (!inst) continue;
    const bg = spriteBg(inst);
    if (!bg) continue; // no sprite configured — skip (office is sprite-only)

    const wrap = document.createElement('div');
    wrap.className = 'office-agent';
    wrap.dataset.termId = String(termId);
    wrap.style.left = `${slot.x}px`;
    wrap.style.top = `${slot.y}px`;
    if (termId === activeTermId) wrap.classList.add('active');

    // Optional custom title — floats above the sprite's head as a "crown"
    // label. Appended FIRST so it sits before the sprite in DOM order;
    // absolute positioning in office.css parks it at top:-12px.
    const customTitle = titleOf(inst.role);
    if (customTitle) {
      const crown = document.createElement('div');
      crown.className = 'office-agent-title';
      crown.textContent = customTitle;
      crown.title = customTitle;
      wrap.appendChild(crown);
    }

    const sprite = document.createElement('div');
    sprite.className = 'avatar-sprite office-sprite';
    const state = computeStateForInst(inst);
    if (state) sprite.classList.add(state);
    sprite.style.backgroundImage = bg;
    wrap.appendChild(sprite);

    // Nameplate under the sprite
    const label = document.createElement('div');
    label.className = 'office-agent-label';
    label.textContent = inst.role;
    wrap.appendChild(label);

    // Click = focus that terminal (same as org chart)
    // Click = focus the corresponding terminal WITHOUT closing the office.
    // Highlight the newly-active agent locally so the user gets visual feedback.
    wrap.addEventListener('click', () => {
      switchTerminal(termId);
      agentsLayer.querySelectorAll('.office-agent.active').forEach((e) => e.classList.remove('active'));
      wrap.classList.add('active');
    });

    agentsLayer.appendChild(wrap);
  }
}

// Update agent sprite state classes without rebuilding the DOM (so walking
// animations don't restart every second).
function tickOffice() {
  if (!officeOpen) return;
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  for (const [termId, _slot] of slotAssignments) {
    const inst = terminals.get(termId);
    if (!inst) continue;
    const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${termId}"]`);
    if (!wrap) continue;
    const sprite = wrap.querySelector('.avatar-sprite') as HTMLElement | null;
    if (!sprite) continue;
    const stateCls = computeStateForInst(inst);
    const desired = 'avatar-sprite office-sprite' + (stateCls ? ' ' + stateCls : '');
    if (sprite.className !== desired) sprite.className = desired;
  }
}

// ---------- Message fly (send_message) ----------
//
// Lightweight counterpart to fireOfficeTravel — when a send_message fires,
// a small ✉️ (or 🚨 for urgent) flies from source slot to target slot without
// cloning the whole sprite. This distinguishes peer chatter from heavy task
// handoff visually.
export function fireOfficeMessageFly(sourceTermId: number, targetTermId: number, urgent: boolean, summary: string = '') {
  if (!officeOpen) return;
  if (sourceTermId === targetTermId) return;
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const fromSlot = slotAssignments.get(sourceTermId);
  const toSlot = slotAssignments.get(targetTermId);
  if (!fromSlot || !toSlot) return;

  // A: source pulse ring — 40px circle expanding outward at the origin
  // sprite's center. Instant visual cue to look HERE before the
  // envelope has had time to travel.
  const pulse = document.createElement('div');
  pulse.className = 'office-message-pulse' + (urgent ? ' urgent' : '');
  pulse.style.left = `${fromSlot.x + 16}px`;
  pulse.style.top = `${fromSlot.y + 24}px`;
  agentsLayer.appendChild(pulse);
  setTimeout(() => pulse.remove(), 700);

  const plane = document.createElement('div');
  plane.className = 'office-message-fly' + (urgent ? ' urgent' : '');
  plane.textContent = urgent ? '🚨' : '✉️';
  plane.style.left = `${fromSlot.x + 10}px`;
  plane.style.top = `${fromSlot.y + 18}px`;
  agentsLayer.appendChild(plane);

  // Optional summary label trailing the plane — gives the viewer a
  // glimpse of what's being sent without having to open the terminal.
  // Trimmed short: the plane is small and the label mustn't overlap the
  // destination agent once it lands.
  let label: HTMLDivElement | null = null;
  if (summary) {
    const trimmed = summary.length > 36 ? summary.slice(0, 33) + '…' : summary;
    label = document.createElement('div');
    label.className = 'office-message-label' + (urgent ? ' urgent' : '');
    label.textContent = trimmed;
    label.style.left = `${fromSlot.x + 10}px`;
    label.style.top = `${fromSlot.y + 2}px`;
    agentsLayer.appendChild(label);
  }

  const dx = (toSlot.x + 10) - (fromSlot.x + 10);
  const dy = (toSlot.y + 18) - (fromSlot.y + 18);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    plane.style.transform = `translate(${dx}px, ${dy}px) scale(1.3)`;
    if (label) label.style.transform = `translate(${dx}px, ${dy}px)`;
  }));
  // Travel now matches the new 2.2s CSS transition (was 1.4s).
  setTimeout(() => { plane.style.opacity = '0'; if (label) label.style.opacity = '0'; }, 2200);
  setTimeout(() => { plane.remove(); if (label) label.remove(); }, 2800);

  // C: landing chat bubble above the target sprite — persists ~2s so
  // the viewer can read the message content after their eye has
  // followed the envelope across the room. Room coordinates; bubble
  // lives on the same agentsLayer.
  if (summary) {
    const trimmed = summary.length > 80 ? summary.slice(0, 77) + '…' : summary;
    setTimeout(() => {
      if (!agentsLayer.isConnected) return;
      const bubble = document.createElement('div');
      bubble.className = 'office-message-landing' + (urgent ? ' urgent' : '');
      bubble.textContent = trimmed;
      // Rough center-above-target; width isn't known before paint so
      // we use max-width (220 in CSS) and nudge left by ~a half.
      bubble.style.left = `${toSlot.x - 44}px`;   // center 32-wide sprite, bubble ~120
      bubble.style.top = `${toSlot.y - 28}px`;    // above the sprite head
      agentsLayer.appendChild(bubble);
      setTimeout(() => bubble.remove(), 2300);
    }, 2200);
  }

  // B: conversation trail — fade-out curve from source to target,
  // drawn INSIDE agentsLayer so the coordinates match room space.
  // The layer keeps a single <svg> with multiple <path>s; each fades
  // independently and self-removes after 5s.
  setTimeout(() => {
    if (!agentsLayer.isConnected) return;
    import('./message-trail.js').then((m) => m.drawMessageTrail(
      agentsLayer,
      fromSlot.x + 16, fromSlot.y + 24,
      toSlot.x + 16, toSlot.y + 24,
      urgent,
    ));
  }, 2200);
}

// ---------- Travel within the office ----------
//
// When a dispatch happens while office is open, clone the source agent's
// sprite and walk it across the room to the target's slot, then back.

export function fireOfficeTravel(sourceTermId: number, targetTermId: number, summary: string = '') {
  if (!officeOpen) return;
  if (sourceTermId === targetTermId) return;
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const fromSlot = slotAssignments.get(sourceTermId);
  const toSlot = slotAssignments.get(targetTermId);
  if (!fromSlot || !toSlot) return;

  const fromInst = terminals.get(sourceTermId);
  if (!fromInst) return;
  const bg = spriteBg(fromInst);
  if (!bg) return;

  const traveler = document.createElement('div');
  traveler.className = 'avatar-sprite office-sprite working office-traveler';
  traveler.style.backgroundImage = bg;
  traveler.style.left = `${fromSlot.x}px`;
  traveler.style.top = `${fromSlot.y}px`;
  agentsLayer.appendChild(traveler);

  // Delivery bubble — prefer the summary text so the viewer sees WHAT's
  // being handed over, not just that a handoff happened. Falls back to
  // `→` for dispatches without a task preview (shouldn't happen in
  // practice, but cheap safety net).
  const bubble = document.createElement('div');
  bubble.className = 'avatar-bubble dispatch office-traveler-bubble';
  const trimmed = summary ? (summary.length > 42 ? summary.slice(0, 39) + '…' : summary) : '';
  bubble.textContent = trimmed || '→';
  if (trimmed) bubble.classList.add('has-summary');
  bubble.title = summary;  // full text on hover in case the trim swallowed the point
  bubble.style.left = `${fromSlot.x + 16}px`;
  bubble.style.top = `${fromSlot.y - 6}px`;
  agentsLayer.appendChild(bubble);

  // Stand NEXT to the target, not on top of it.
  const approach = approachSpot(fromSlot, toSlot);
  const dx = approach.x - fromSlot.x;
  const dy = approach.y - fromSlot.y;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    traveler.style.transform = `translate(${dx}px, ${dy}px)`;
    bubble.style.transform = `translate(${dx}px, ${dy}px)`;
  }));

  // Pause at target, then walk back
  setTimeout(() => {
    traveler.style.transform = `translate(0px, 0px)`;
    bubble.remove();
  }, 1400);
  setTimeout(() => {
    traveler.remove();
  }, 2700);
}

// ---------- Completion travel: worker walks to manager, reports, walks back ----------

export function fireOfficeCompletion(completedId: number, managerId: number) {
  if (!officeOpen) return;
  if (completedId === managerId) return;
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const fromSlot = slotAssignments.get(completedId);
  const toSlot = slotAssignments.get(managerId);
  if (!fromSlot || !toSlot) return;

  const fromInst = terminals.get(completedId);
  if (!fromInst) return;
  const bg = spriteBg(fromInst);
  if (!bg) return;

  const traveler = document.createElement('div');
  traveler.className = 'avatar-sprite office-sprite working office-traveler completion';
  traveler.style.backgroundImage = bg;
  traveler.style.left = `${fromSlot.x}px`;
  traveler.style.top = `${fromSlot.y}px`;
  agentsLayer.appendChild(traveler);

  const bubble = document.createElement('div');
  bubble.className = 'avatar-bubble complete office-traveler-bubble';
  bubble.textContent = '🏁';
  bubble.style.left = `${fromSlot.x + 16}px`;
  bubble.style.top = `${fromSlot.y - 6}px`;
  agentsLayer.appendChild(bubble);

  const approach = approachSpot(fromSlot, toSlot);
  const dx = approach.x - fromSlot.x;
  const dy = approach.y - fromSlot.y;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    traveler.style.transform = `translate(${dx}px, ${dy}px)`;
    bubble.style.transform = `translate(${dx}px, ${dy}px)`;
  }));

  setTimeout(() => { traveler.style.transform = 'translate(0,0)'; bubble.remove(); }, 1500);
  setTimeout(() => { traveler.remove(); }, 2900);
}

// ---------- Ambient actions: fidgets and thought bubbles ----------
//
// Purpose: make the office feel alive even when no events are firing.
// Every few seconds, pick a random non-busy agent and do a small action:
//   * fidget  — translate +/-16px horizontally for 1s, then back
//   * thought — briefly show a 💭 thought bubble (thinking state only)
// Uses transform on the .office-agent wrapper so it stacks on top of the
// sprite's own animation (walk/sit).

let ambientTimer: number | null = null;
// When was each agent last ambient-animated — avoid spamming the same agent.
const lastAmbient = new Map<number, number>();

function pickAmbientAgent(): { inst: any; slot: Slot } | null {
  const now = Date.now();
  const candidates: { inst: any; slot: Slot }[] = [];
  for (const [termId, slot] of slotAssignments) {
    const inst = terminals.get(termId);
    if (!inst) continue;
    const last = lastAmbient.get(termId) || 0;
    if (now - last < 8000) continue; // give each agent a cooldown
    candidates.push({ inst, slot });
  }
  if (!candidates.length) return null;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function doFidget(termId: number, slot: Slot, slow = false) {
  const wrap = document.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
  if (!wrap) return;
  // Idle agents take shorter steps and move more slowly — "no-op" body language.
  const range = slow ? 6 + Math.floor(Math.random() * 8) : 12 + Math.floor(Math.random() * 10);
  const dx = (Math.random() < 0.5 ? -1 : 1) * range;
  // Clamp so the agent doesn't walk off the edge.
  const maxLeft = 300 - 32;
  const target = Math.max(0, Math.min(maxLeft, slot.x + dx));
  const transitionMs = slow ? 1600 : 900;
  const holdMs = slow ? 2000 : 1200;
  wrap.style.transition = `transform ${transitionMs}ms cubic-bezier(0.4, 0.0, 0.3, 1)`;
  wrap.style.transform = `translateX(${target - slot.x}px)`;
  setTimeout(() => { wrap.style.transform = `translateX(0)`; }, holdMs);
  setTimeout(() => { wrap.style.transition = ''; wrap.style.transform = ''; }, holdMs + transitionMs + 200);
}

// Emoji pool for thought bubbles — mostly 💭, occasional 🤔 / 💡 for variety.
const THOUGHT_EMOJIS: { emoji: string; weight: number }[] = [
  { emoji: '💭', weight: 70 },
  { emoji: '🤔', weight: 20 },
  { emoji: '💡', weight: 10 },
];

function pickThoughtEmoji(): string {
  const total = THOUGHT_EMOJIS.reduce((s, e) => s + e.weight, 0);
  let roll = Math.random() * total;
  for (const e of THOUGHT_EMOJIS) {
    roll -= e.weight;
    if (roll <= 0) return e.emoji;
  }
  return '💭';
}

function doThoughtBubble(termId: number) {
  const wrap = document.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
  if (!wrap) return;
  // Avoid stacking multiple bubbles on the same agent.
  if (wrap.querySelector('.office-thought')) return;
  const bubble = document.createElement('div');
  bubble.className = 'office-thought';
  bubble.textContent = pickThoughtEmoji();
  wrap.appendChild(bubble);
  setTimeout(() => bubble.remove(), 2200);
}

// ---------- Ambient thought bubbles ----------
//
// Independent loop from `ambientTick` — every couple of seconds, pick a
// random agent and occasionally float a 💭 above their head. Runs across
// all states (working/thinking/idle) so the office feels alive even when
// nothing else is happening. Per-agent cooldown prevents the same face
// from bubbling repeatedly.

let thoughtTimer: number | null = null;
const lastThought = new Map<number, number>();
const THOUGHT_COOLDOWN_MS = 12_000;     // don't re-bubble the same agent within 12s
const THOUGHT_TRIGGER_CHANCE = 0.55;    // chance to actually show a bubble per tick

function thoughtBubbleTick() {
  if (!officeOpen) return;
  if (Math.random() > THOUGHT_TRIGGER_CHANCE) return;

  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;

  const now = Date.now();
  const eligible: number[] = [];
  for (const [termId] of slotAssignments) {
    const last = lastThought.get(termId) || 0;
    if (now - last < THOUGHT_COOLDOWN_MS) continue;
    const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
    if (!wrap) continue;
    // Skip agents currently away (walking to coffee / in discussion).
    if (wrap.style.opacity === '0') continue;
    // Skip if a bubble is already floating.
    if (wrap.querySelector('.office-thought')) continue;
    eligible.push(termId);
  }
  if (!eligible.length) return;

  const pick = eligible[Math.floor(Math.random() * eligible.length)];
  lastThought.set(pick, now);
  doThoughtBubble(pick);
}

function startThoughtBubbles() {
  if (thoughtTimer !== null) return;
  const schedule = () => {
    if (!officeOpen) return;
    thoughtBubbleTick();
    // 2-4 second spread so bubbles feel irregular, not metronomic.
    const nextIn = 2000 + Math.random() * 2000;
    thoughtTimer = window.setTimeout(schedule, nextIn) as unknown as number;
  };
  schedule();
}

function stopThoughtBubbles() {
  if (thoughtTimer !== null) {
    clearTimeout(thoughtTimer as unknown as number);
    thoughtTimer = null;
  }
}

// Fixture break: agent walks to a fixed wall-mounted fixture (coffee machine
// or plant), shows a thought bubble, pauses, then walks back. Shared by
// doCoffeeBreak and doPlantBreak.
function doFixtureBreak(termId: number, spot: { x: number; y: number }, bubbleEmoji: string, cssClass: string) {
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const slot = slotAssignments.get(termId);
  if (!slot) return;
  const inst = terminals.get(termId);
  if (!inst) return;
  const bg = spriteBg(inst);
  if (!bg) return;

  const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
  if (!wrap) return;
  // Hide the original while the clone walks over, otherwise we'd see two copies.
  wrap.style.opacity = '0';

  const traveler = document.createElement('div');
  traveler.className = `avatar-sprite office-sprite working office-traveler ${cssClass}`;
  traveler.style.backgroundImage = bg;
  traveler.style.left = `${slot.x}px`;
  traveler.style.top = `${slot.y}px`;
  agentsLayer.appendChild(traveler);

  const bubble = document.createElement('div');
  bubble.className = `avatar-bubble office-traveler-bubble ${cssClass}`;
  bubble.textContent = bubbleEmoji;
  bubble.style.left = `${slot.x + 16}px`;
  bubble.style.top = `${slot.y - 6}px`;
  agentsLayer.appendChild(bubble);

  const dx = spot.x - slot.x;
  const dy = spot.y - slot.y;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    traveler.style.transform = `translate(${dx}px, ${dy}px)`;
    bubble.style.transform = `translate(${dx}px, ${dy}px)`;
  }));

  // Pause at fixture, then walk back.
  setTimeout(() => {
    traveler.style.transform = 'translate(0, 0)';
    bubble.remove();
  }, 2200);
  setTimeout(() => {
    traveler.remove();
    wrap.style.opacity = '';
  }, 3900);
}

function doCoffeeBreak(termId: number) { doFixtureBreak(termId, COFFEE_SPOT, '☕', 'coffee'); }
function doPlantBreak(termId: number)  { doFixtureBreak(termId, PLANT_SPOT,  '🪴', 'plant'); }

// Manager rounds: manager walks to a random worker's slot, pauses, returns.
// "Checking in on the team."
function doManagerRounds(managerId: number) {
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const managerSlot = slotAssignments.get(managerId);
  if (!managerSlot) return;
  // Pick any non-manager agent as the target location
  const targets: Slot[] = [];
  for (const [termId, slot] of slotAssignments) {
    if (termId !== managerId) targets.push(slot);
  }
  if (!targets.length) return;
  const target = targets[Math.floor(Math.random() * targets.length)];

  const inst = terminals.get(managerId);
  if (!inst) return;
  const bg = spriteBg(inst);
  if (!bg) return;

  const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${managerId}"]`) as HTMLElement | null;
  if (!wrap) return;
  wrap.style.opacity = '0';

  const traveler = document.createElement('div');
  traveler.className = 'avatar-sprite office-sprite working office-traveler rounds';
  traveler.style.backgroundImage = bg;
  traveler.style.left = `${managerSlot.x}px`;
  traveler.style.top = `${managerSlot.y}px`;
  agentsLayer.appendChild(traveler);

  // Stand NEXT to the target worker, not on top of them.
  const approach = approachSpot(managerSlot, target);
  const dx = approach.x - managerSlot.x;
  const dy = approach.y - managerSlot.y;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    traveler.style.transform = `translate(${dx}px, ${dy}px)`;
  }));

  setTimeout(() => { traveler.style.transform = 'translate(0, 0)'; }, 2000);
  setTimeout(() => { traveler.remove(); wrap.style.opacity = ''; }, 3700);
}

// Group discussion: 2-3 non-manager agents walk over to the manager's desk,
// stand in a semi-circle around them with 💬 bubbles, chat for a few seconds,
// then walk back. Represents "ad-hoc team meeting".
function doGroupDiscussion() {
  if (!officeOpen) return;
  const agentsLayer = document.getElementById('office-agents');
  if (!agentsLayer) return;
  const managerId = findManagerId();
  if (managerId === null) return;
  const managerSlot = slotAssignments.get(managerId);
  if (!managerSlot) return;

  // Pool of eligible participants: role-assigned, not the manager, not already
  // away (opacity 0 means they're in another travel animation).
  const candidates: number[] = [];
  for (const [termId] of slotAssignments) {
    if (termId === managerId) continue;
    const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
    if (!wrap || wrap.style.opacity === '0') continue;
    candidates.push(termId);
  }
  if (candidates.length < 2) return;

  // Shuffle and pick 2-3 (capped at pool size)
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const wanted = 2 + Math.floor(Math.random() * 2);   // 2 or 3
  const participants = candidates.slice(0, Math.min(wanted, candidates.length));

  // Semi-circle positions around the manager.
  // Manager is at roughly y=22 (wall-facing), so participants stand BELOW them.
  const circle = [
    { x: managerSlot.x - 40, y: managerSlot.y + 44 },   // lower-left
    { x: managerSlot.x + 40, y: managerSlot.y + 44 },   // lower-right
    { x: managerSlot.x,      y: managerSlot.y + 64 },   // further below, centre
  ];

  // Discussion lasts 4-6 seconds
  const discussDur = 4000 + Math.random() * 2000;

  participants.forEach((termId, i) => {
    const slot = slotAssignments.get(termId);
    if (!slot) return;
    const inst = terminals.get(termId);
    if (!inst) return;
    const bg = spriteBg(inst);
    if (!bg) return;
    const wrap = agentsLayer.querySelector(`.office-agent[data-term-id="${termId}"]`) as HTMLElement | null;
    if (!wrap) return;

    wrap.style.opacity = '0';

    const traveler = document.createElement('div');
    traveler.className = 'avatar-sprite office-sprite working office-traveler discussion';
    traveler.style.backgroundImage = bg;
    traveler.style.left = `${slot.x}px`;
    traveler.style.top = `${slot.y}px`;
    agentsLayer.appendChild(traveler);

    // Target circle position, clamped inside the 300-wide room
    const target = circle[i % circle.length];
    const tx = Math.max(0, Math.min(300 - 32, target.x));
    const ty = Math.max(0, Math.min(240 - 64, target.y));
    const dx = tx - slot.x;
    const dy = ty - slot.y;

    // 💬 bubble that appears AFTER arrival and stays for the discussion.
    const bubble = document.createElement('div');
    bubble.className = 'avatar-bubble office-discussion-bubble';
    bubble.textContent = '💬';
    bubble.style.left = `${tx + 8}px`;
    bubble.style.top = `${ty - 4}px`;
    bubble.style.opacity = '0';
    agentsLayer.appendChild(bubble);

    // Walk over
    requestAnimationFrame(() => requestAnimationFrame(() => {
      traveler.style.transform = `translate(${dx}px, ${dy}px)`;
    }));

    // Show bubble once they've arrived (traveler transition is 1.1s)
    setTimeout(() => { bubble.style.opacity = '1'; }, 1200);

    // Walk back + fade bubble
    setTimeout(() => {
      traveler.style.transform = 'translate(0, 0)';
      bubble.style.opacity = '0';
    }, 1200 + discussDur);

    // Clean up
    setTimeout(() => {
      traveler.remove();
      bubble.remove();
      wrap.style.opacity = '';
    }, 1200 + discussDur + 1400);
  });
}

function findManagerId(): number | null {
  for (const [termId] of slotAssignments) {
    const inst = terminals.get(termId);
    if (!inst) continue;
    const cfg = availableRoles.find((r: any) => r.role === inst.role);
    if (inst.role === 'manager' || cfg?.tag === 'manager') return termId;
  }
  return null;
}

function ambientTick() {
  if (!officeOpen) return;

  // 18% chance per tick: trigger a group discussion (2-3 workers → manager)
  // instead of a per-agent action. Runs INSTEAD of individual ambient.
  if (Math.random() < 0.18) {
    doGroupDiscussion();
    return;
  }

  const pick = pickAmbientAgent();
  if (!pick) return;
  const { inst, slot } = pick;
  const state = computeStateForInst(inst);
  lastAmbient.set(inst.id, Date.now());
  const isManager = inst.role === 'manager' ||
    availableRoles.find((r: any) => r.role === inst.role)?.tag === 'manager';

  if (state === 'working') {
    if (Math.random() < 0.35) doFidget(inst.id, slot);
    return;
  }

  if (state === 'thinking') {
    const r = Math.random();
    if (r < 0.55)      doThoughtBubble(inst.id);
    else               doFidget(inst.id, slot);
    return;
  }

  // idle state — coffee / plant / gentle fidget (group discussion replaces solo rounds)
  if (isManager) {
    const r = Math.random();
    if (r < 0.50)      doFidget(inst.id, slot, true);
    else if (r < 0.75) doCoffeeBreak(inst.id);
    else               doPlantBreak(inst.id);
  } else {
    const r = Math.random();
    if (r < 0.55)      doFidget(inst.id, slot, true);
    else if (r < 0.75) doCoffeeBreak(inst.id);
    else if (r < 0.90) doPlantBreak(inst.id);
    // 10% no-op
  }
}

function startAmbient() {
  if (ambientTimer !== null) return;
  // Fire roughly every 5-9 seconds (randomized each cycle)
  const schedule = () => {
    if (!officeOpen) return;
    ambientTick();
    const nextIn = 5000 + Math.random() * 4000;
    ambientTimer = window.setTimeout(schedule, nextIn) as unknown as number;
  };
  schedule();
}

function stopAmbient() {
  if (ambientTimer !== null) {
    clearTimeout(ambientTimer as unknown as number);
    ambientTimer = null;
  }
}

// ---------- Open / close ----------

function updateClock() {
  const el = document.getElementById('office-clock');
  if (!el) return;
  const now = new Date();
  const h = now.getHours().toString().padStart(2, '0');
  const m = now.getMinutes().toString().padStart(2, '0');
  el.textContent = `${h}:${m}`;
}

// Persistence key for the open/closed state. Saved on every toggle so
// the next renderer boot can restore whichever mode the user was in.
const OFFICE_OPEN_KEY = 'officeOpen';

export function openOffice() {
  const modal = document.getElementById('office-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  officeOpen = true;
  renderOffice();
  updateClock();
  if (officeTick === null) officeTick = window.setInterval(tickOffice, 1000);
  if (clockTick === null) clockTick = window.setInterval(updateClock, CLOCK_UPDATE_MS);
  startAmbient();
  startThoughtBubbles();
  try { chrome.storage.local.set({ [OFFICE_OPEN_KEY]: true }); } catch { /* storage unavailable in some contexts */ }
}

export function closeOffice() {
  const modal = document.getElementById('office-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  officeOpen = false;
  if (officeTick !== null) { clearInterval(officeTick); officeTick = null; }
  if (clockTick !== null)  { clearInterval(clockTick);  clockTick  = null; }
  stopAmbient();
  stopThoughtBubbles();
  try { chrome.storage.local.set({ [OFFICE_OPEN_KEY]: false }); } catch { /* storage unavailable */ }
}

export function isOfficeOpen(): boolean {
  return officeOpen;
}

// ---------- Init ----------

function initOfficeDrag() {
  const header = document.getElementById('office-header');
  const panel  = document.getElementById('office-panel');
  if (!header || !panel) return;

  let dragging = false;
  let startX = 0, startY = 0;
  let origLeft = 0, origTop = 0;

  header.addEventListener('pointerdown', (e: PointerEvent) => {
    // Don't start drag if clicking the close button.
    if ((e.target as HTMLElement).tagName === 'BUTTON') return;
    dragging = true;
    header.classList.add('dragging');
    header.setPointerCapture(e.pointerId);
    startX = e.clientX;
    startY = e.clientY;
    const rect = panel.getBoundingClientRect();
    origLeft = rect.left;
    origTop  = rect.top;
    e.preventDefault();
  });

  header.addEventListener('pointermove', (e: PointerEvent) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const newLeft = Math.max(0, origLeft + dx);
    const newTop  = Math.max(0, origTop  + dy);
    panel.style.right  = 'auto';
    panel.style.left   = `${newLeft}px`;
    panel.style.top    = `${newTop}px`;
  });

  const stopDrag = () => { dragging = false; header.classList.remove('dragging'); };
  header.addEventListener('pointerup',    stopDrag);
  header.addEventListener('pointercancel', stopDrag);
}

export function initOffice() {
  const btnShow = document.getElementById('btn-show-office');
  const btnClose = document.getElementById('btn-close-office');
  const backdrop = document.getElementById('office-backdrop');
  if (btnShow) btnShow.addEventListener('click', openOffice);
  if (btnClose) btnClose.addEventListener('click', closeOffice);
  if (backdrop) backdrop.addEventListener('click', closeOffice);
  initOfficeDrag();

  // Restore open/closed state from the last session. Fires async — the
  // office modal briefly flashes closed on boot regardless, then opens
  // itself if the user had it up last time. Cheap + low-risk; the
  // empty-room state is legal (agents render as they connect).
  try {
    chrome.storage.local.get([OFFICE_OPEN_KEY], (result) => {
      if (result && result[OFFICE_OPEN_KEY]) openOffice();
    });
  } catch { /* storage unavailable */ }

  // Re-render when agents are added or removed
  window.addEventListener('agents-changed', () => {
    if (officeOpen) renderOffice();
  });

  // Re-render when teams change (renames, membership edits, deletes).
  window.addEventListener('team-groups-changed', () => {
    if (officeOpen) renderOffice();
  });

  // In-room animation when a dispatch fires.
  // - isMessage=true → paper airplane / quick fly (send_message)
  // - isMessage=false → full walk-over animation (write_to_terminal task dispatch)
  window.addEventListener('agent-dispatch', ((e: CustomEvent) => {
    const { sourceId, targetId, isMessage, urgent, summary } = e.detail || {};
    if (typeof sourceId !== 'number' || typeof targetId !== 'number') return;
    const snippet = typeof summary === 'string' ? summary.trim() : '';
    if (isMessage) {
      fireOfficeMessageFly(sourceId, targetId, !!urgent, snippet);
    } else {
      fireOfficeTravel(sourceId, targetId, snippet);
    }
  }) as EventListener);

  // Worker reports completion — walk to manager, pause, walk back
  window.addEventListener('agent-complete', ((e: CustomEvent) => {
    const { completedId, managerId } = e.detail || {};
    if (typeof completedId === 'number' && typeof managerId === 'number') {
      fireOfficeCompletion(completedId, managerId);
    }
  }) as EventListener);
}
