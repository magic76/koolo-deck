// UX celebration effects — confetti on task completion and animated
// dispatch flow line on handoff. Canvas + SVG overlays, no dependencies.
// DOM-lookup mirrors terminal-agent-state.ts: query by data-role /
// data-term-id so the effects work regardless of sidebar scroll state.

const CONFETTI_COLORS = ['#f0a020', '#4ea3ff', '#e65252', '#4caf50', '#9c27b0'];
const CONFETTI_COUNT = 30;
const CONFETTI_LIFETIME_MS = 500;
const DISPATCH_FLOW_DURATION_MS = 600;
const DISPATCH_FLOW_FADE_MS = 400;

function findCardByRole(role: string): HTMLElement | null {
  if (!role) return null;
  return document.querySelector(
    `.agent-card[data-role="${role}"]`,
  ) as HTMLElement | null;
}

/**
 * Spawn a ~30-particle confetti burst from the agent card matching
 * `role`. Creates a temporary canvas pinned over the card, animates
 * particles with gravity + rotation for 500ms, then removes the canvas.
 * No-ops if the card isn't currently rendered (sidebar filtered, etc).
 */
export function spawnConfetti(role: string): void {
  const card = findCardByRole(role);
  if (!card) return;
  const rect = card.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const canvas = document.createElement('canvas');
  canvas.width = rect.width;
  canvas.height = rect.height;
  canvas.style.position = 'fixed';
  canvas.style.left = `${rect.left}px`;
  canvas.style.top = `${rect.top}px`;
  canvas.style.pointerEvents = 'none';
  canvas.style.zIndex = '70';
  document.body.appendChild(canvas);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.remove();
    return;
  }
  // Alias to a locally-typed const so the nested `frame` closure keeps the
  // non-null narrowing (TS drops narrowing of outer consts inside callbacks).
  const g: CanvasRenderingContext2D = ctx;

  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const particles: Array<{
    x: number; y: number; vx: number; vy: number;
    color: string; size: number; rotation: number; vr: number;
  }> = [];
  for (let i = 0; i < CONFETTI_COUNT; i++) {
    const angle = (Math.PI * 2 * i) / CONFETTI_COUNT + Math.random() * 0.5;
    const speed = 2 + Math.random() * 3;
    particles.push({
      x: cx,
      y: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 2,
      color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
      size: 4 + Math.random() * 4,
      rotation: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.4,
    });
  }

  const start = performance.now();
  function frame(now: number): void {
    const elapsed = now - start;
    const alpha = Math.max(0, 1 - elapsed / CONFETTI_LIFETIME_MS);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.globalAlpha = alpha;
    for (const p of particles) {
      p.vy += 0.3;
      p.x += p.vx;
      p.y += p.vy;
      p.rotation += p.vr;
      g.save();
      g.translate(p.x, p.y);
      g.rotate(p.rotation);
      g.fillStyle = p.color;
      g.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
      g.restore();
    }
    if (elapsed < CONFETTI_LIFETIME_MS) {
      requestAnimationFrame(frame);
    } else {
      canvas.remove();
    }
  }
  requestAnimationFrame(frame);
}

/**
 * Draw an animated SVG path from the dispatcher's card to the worker's
 * card. The path strokes itself in over 600ms (stroke-dashoffset → 0),
 * then fades out. Uses --accent with a glow drop-shadow. No-ops if
 * either card isn't rendered or the roles are equal.
 */
export function drawDispatchFlow(fromRole: string, toRole: string): void {
  if (!fromRole || !toRole || fromRole === toRole) return;
  const fromCard = findCardByRole(fromRole);
  const toCard = findCardByRole(toRole);
  if (!fromCard || !toCard) return;
  const fromRect = fromCard.getBoundingClientRect();
  const toRect = toCard.getBoundingClientRect();
  if (!fromRect.width || !toRect.width) return;

  let layer = document.getElementById('ux-dispatch-flow-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'ux-dispatch-flow-layer';
    layer.className = 'ux-dispatch-flow-layer';
    document.body.appendChild(layer);
  }

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.classList.add('ux-dispatch-flow-svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  layer.appendChild(svg);

  const x1 = fromRect.left + fromRect.width / 2;
  const y1 = fromRect.top + fromRect.height / 2;
  const x2 = toRect.left + toRect.width / 2;
  const y2 = toRect.top + toRect.height / 2;

  // Bow the curve perpendicular to the connecting line so A→B and B→A
  // arcs don't overlap identically — same trick message-trail.ts uses.
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.max(1, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const bow = Math.min(50, len * 0.15);
  const cx = (x1 + x2) / 2 + nx * bow;
  const cy = (y1 + y2) / 2 + ny * bow;

  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute('d', `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`);
  path.classList.add('ux-dispatch-flow-path');
  svg.appendChild(path);

  const totalLen = path.getTotalLength();
  path.style.strokeDasharray = `${totalLen}`;
  path.style.strokeDashoffset = `${totalLen}`;
  // Force reflow so the CSS transition fires on the next frame.
  void path.getBoundingClientRect();
  path.style.transition = `stroke-dashoffset ${DISPATCH_FLOW_DURATION_MS}ms ease-out, opacity ${DISPATCH_FLOW_FADE_MS}ms ease-out ${DISPATCH_FLOW_DURATION_MS}ms`;
  path.style.strokeDashoffset = '0';

  setTimeout(() => {
    path.style.opacity = '0';
  }, DISPATCH_FLOW_DURATION_MS);
  setTimeout(() => {
    svg.remove();
  }, DISPATCH_FLOW_DURATION_MS + DISPATCH_FLOW_FADE_MS + 50);
}
