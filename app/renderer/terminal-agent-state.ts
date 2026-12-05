// Agent state machine + avatar animations extracted from terminal.ts.
//
// Pure functions only — no imports from terminal.ts so there is no circular
// dependency. computeAgentState accepts a structural subtype; the animations
// query the DOM directly via data attributes.

// Minimal interface for agent-state computation. TerminalInstance satisfies
// this structurally, but we don't import it to avoid a circular dep.
interface AgentTimings {
  completedMarker: string;
  wsConnected: boolean;
  lastActivityAt: number;
  taskStartedAt: number;
  taskEndedAt: number;
}

export const BUSY_TIMEOUT_MS = 30 * 60 * 1000; // 30 min
export const WORKING_ACTIVITY_MS = 5000;        // < 5s since last chunk = working

export function computeAgentState(inst: AgentTimings): '' | 'done' | 'working' | 'thinking' | 'idle' {
  if (inst.completedMarker) return 'done';
  if (!inst.wsConnected) return '';
  const now = Date.now();
  const sinceActivity = inst.lastActivityAt ? now - inst.lastActivityAt : Infinity;
  const hasActiveTask = inst.taskStartedAt > inst.taskEndedAt
    && now - inst.taskStartedAt < BUSY_TIMEOUT_MS;

  if (hasActiveTask) {
    return sinceActivity < WORKING_ACTIVITY_MS ? 'working' : 'thinking';
  }
  if (sinceActivity < WORKING_ACTIVITY_MS) return 'working';
  if (sinceActivity < 30000) return 'thinking';
  return 'idle';
}

export function fireCompletionAnimation(termId: number) {
  const card = document.querySelector(`.agent-card[data-term-id="${termId}"]`);
  if (!card) return;
  const avatar = card.querySelector('.agent-card-avatar') as HTMLElement | null;
  if (!avatar) return;
  for (let i = 0; i < 6; i++) {
    const s = document.createElement('div');
    s.className = `avatar-sparkle s${i}`;
    s.textContent = '✦';
    avatar.appendChild(s);
  }
  const bubble = document.createElement('div');
  bubble.className = 'avatar-bubble complete';
  bubble.textContent = '!';
  avatar.appendChild(bubble);
  setTimeout(() => {
    avatar.querySelectorAll('.avatar-sparkle, .avatar-bubble').forEach((e) => e.remove());
  }, 2500);
}

export function fireDispatchAnimation(termId: number) {
  const card = document.querySelector(`.agent-card[data-term-id="${termId}"]`);
  if (!card) return;
  const avatar = card.querySelector('.agent-card-avatar') as HTMLElement | null;
  if (!avatar) return;
  avatar.classList.add('startle');
  setTimeout(() => avatar.classList.remove('startle'), 550);
  const bubble = document.createElement('div');
  bubble.className = 'avatar-bubble dispatch';
  bubble.textContent = '!';
  avatar.appendChild(bubble);
  setTimeout(() => bubble.remove(), 1500);
}

export function fireMessageAnimation(
  sourceTermId: number,
  targetTermId: number,
  urgent = false,
  summary: string = '',
) {
  if (sourceTermId === targetTermId) return;
  const listEl = document.getElementById('agent-list');
  if (!listEl) return;
  const fromCard = listEl.querySelector(`.agent-card[data-term-id="${sourceTermId}"]`) as HTMLElement | null;
  const toCard = listEl.querySelector(`.agent-card[data-term-id="${targetTermId}"]`) as HTMLElement | null;
  if (!fromCard || !toCard) return;

  const fromRect = fromCard.getBoundingClientRect();
  const toRect = toCard.getBoundingClientRect();
  if (!fromRect.width || !toRect.width) return;

  const fromCx = fromRect.left + fromRect.width / 2;
  const fromCy = fromRect.top + fromRect.height / 2;
  const toCx = toRect.left + toRect.width / 2;
  const toCy = toRect.top + toRect.height / 2;

  // A: source pulse ring — grabs the viewer's eye at the origin agent
  // before the envelope has even begun to travel.
  const pulse = document.createElement('div');
  pulse.className = 'avatar-message-pulse' + (urgent ? ' urgent' : '');
  pulse.style.left = `${fromCx}px`;
  pulse.style.top = `${fromCy}px`;
  document.body.appendChild(pulse);
  setTimeout(() => pulse.remove(), 700);

  const plane = document.createElement('div');
  plane.className = 'avatar-message-fly' + (urgent ? ' urgent' : '');
  plane.textContent = urgent ? '🚨' : '✉️';
  // Offset -8 centers the 32px emoji visually on the card center.
  plane.style.left = `${fromCx - 8}px`;
  plane.style.top = `${fromCy - 8}px`;
  document.body.appendChild(plane);

  const dx = toCx - fromCx;
  const dy = toCy - fromCy;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    plane.style.transform = `translate(${dx}px, ${dy}px) scale(1.2)`;
  }));
  // Travel matches CSS transition (2.2s).
  setTimeout(() => {
    plane.style.opacity = '0';
    setTimeout(() => plane.remove(), 550);
  }, 2200);

  // C: landing chat bubble — spawn above target as envelope arrives.
  // Trimmed aggressively (160 chars) so the bubble isn't wider than a
  // row of agent cards. Empty summary → no bubble (keeps the sidebar
  // quiet for pure keepalive pings etc).
  if (summary) {
    const trimmed = summary.length > 160 ? summary.slice(0, 157) + '…' : summary;
    setTimeout(() => {
      if (!toCard.isConnected) return;
      const toNowRect = toCard.getBoundingClientRect();
      const bubble = document.createElement('div');
      bubble.className = 'avatar-message-landing' + (urgent ? ' urgent' : '');
      bubble.textContent = trimmed;
      // Position tail below the bubble pointing at the target's head.
      document.body.appendChild(bubble);
      // Measure after append so width is known, then center horizontally.
      const bw = bubble.getBoundingClientRect().width;
      const cx = toNowRect.left + toNowRect.width / 2;
      bubble.style.left = `${cx - bw / 2}px`;
      bubble.style.top = `${toNowRect.top - bubble.getBoundingClientRect().height - 10}px`;
      setTimeout(() => bubble.remove(), 2300);
    }, 2200);
  }

  // B: trail curve — lazy-create a viewport-pinned overlay and draw a
  // fading arc. Use a dedicated layer so the SVG doesn't conflict with
  // any office scene that's also open.
  let trailLayer = document.getElementById('global-message-trail-layer') as HTMLElement | null;
  if (!trailLayer) {
    trailLayer = document.createElement('div');
    trailLayer.id = 'global-message-trail-layer';
    trailLayer.className = 'message-trail-layer global';
    document.body.appendChild(trailLayer);
  }
  // Fire trail after the envelope lands so the curve reads as the
  // "wake" left behind, not a separate thing racing it.
  setTimeout(() => {
    // Use fresh rects — cards may have reflowed mid-flight (sidebar
    // search filter, etc); the trail still needs to point at wherever
    // the participants live NOW.
    const f = fromCard.getBoundingClientRect();
    const t = toCard.getBoundingClientRect();
    if (!f.width || !t.width) return;
    import('./message-trail.js').then((m) => m.drawMessageTrail(
      trailLayer!,
      f.left + f.width / 2, f.top + f.height / 2,
      t.left + t.width / 2, t.top + t.height / 2,
      urgent,
    ));
  }, 2200);
}

export function fireTravelAnimation(sourceTermId: number, targetTermId: number) {
  if (sourceTermId === targetTermId) return;
  const listEl = document.getElementById('agent-list');
  if (!listEl) return;
  const fromCard = listEl.querySelector(`.agent-card[data-term-id="${sourceTermId}"]`) as HTMLElement | null;
  const toCard = listEl.querySelector(`.agent-card[data-term-id="${targetTermId}"]`) as HTMLElement | null;
  if (!fromCard || !toCard) return;

  const fromSprite = fromCard.querySelector('.avatar-sprite') as HTMLElement | null;
  if (!fromSprite) return;
  const bgImage = fromSprite.style.backgroundImage || getComputedStyle(fromSprite).backgroundImage;
  if (!bgImage || bgImage === 'none') return;

  const fromRect = fromSprite.getBoundingClientRect();
  const toSpriteEl = toCard.querySelector('.avatar-sprite') as HTMLElement | null;
  const toRect = (toSpriteEl || toCard).getBoundingClientRect();
  if (!fromRect.width || !toRect.width) return;

  const traveler = document.createElement('div');
  traveler.className = 'avatar-sprite working avatar-traveler';
  traveler.style.backgroundImage = bgImage;
  traveler.style.left = `${fromRect.left}px`;
  traveler.style.top = `${fromRect.top}px`;
  document.body.appendChild(traveler);

  const bubble = document.createElement('div');
  bubble.className = 'avatar-bubble dispatch avatar-traveler-bubble';
  bubble.textContent = '→';
  bubble.style.left = `${fromRect.left + fromRect.width / 2}px`;
  bubble.style.top = `${fromRect.top - 4}px`;
  document.body.appendChild(bubble);

  const dx = toRect.left - fromRect.left;
  const dy = toRect.top - fromRect.top;
  const APPROACH_PX = 20;
  const dist = Math.sqrt(dx * dx + dy * dy);
  const ratio = dist > APPROACH_PX ? (dist - APPROACH_PX) / dist : 0;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    traveler.style.transform = `translate(${dx * ratio}px, ${dy * ratio}px)`;
    bubble.style.transform = `translate(${dx * ratio}px, ${dy * ratio}px)`;
  }));

  setTimeout(() => {
    traveler.remove();
    bubble.remove();
  }, 1100);
}
