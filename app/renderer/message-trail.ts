// Demo feature B: conversation relationship trails.
//
// After a message lands on the target, draw a dashed curve from source
// to target that fades over ~5s. The curve is laid down on an SVG layer
// (one for the global/sidebar plane, one inside the office scene) so
// multiple trails can coexist and the viewer can see clusters of recent
// conversation form and dissolve.
//
// Shared by sidebar (terminal-agent-state.ts) and office (office.ts) —
// both hand us source/target rects in the local layer's coordinate
// space and a layer element; we own the SVG + auto-cleanup lifecycle.

const TRAIL_TTL_MS = 5000;

function ensureSvg(layerEl: HTMLElement): SVGSVGElement {
  let svg = layerEl.querySelector('svg.message-trail-svg') as SVGSVGElement | null;
  if (svg) return svg;
  svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('message-trail-svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.style.position = 'absolute';
  svg.style.inset = '0';
  svg.style.pointerEvents = 'none';
  svg.style.overflow = 'visible';
  layerEl.appendChild(svg);
  return svg;
}

/**
 * Draw a decaying curve from (x1,y1) to (x2,y2) inside `layerEl`.
 * Coordinates are expressed in layerEl's own local space (already
 * accounting for whatever transform / scroll that element has), so
 * the caller doesn't need to know about viewport vs room coordinates.
 *
 * Curve is a quadratic bezier with a mid-point bowed perpendicular
 * to the connecting line — ~12% of the segment length — so A→B and
 * B→A arcs don't overlap identically; they curve in opposite
 * directions, letting the viewer tell direction apart at a glance.
 */
export function drawMessageTrail(
  layerEl: HTMLElement,
  x1: number, y1: number,
  x2: number, y2: number,
  urgent: boolean = false,
): void {
  if (!layerEl.isConnected) return;
  const svg = ensureSvg(layerEl);

  // Curve control point: perpendicular offset scaled by segment length.
  // Sign flips based on source.id < target.id style ordering wouldn't help
  // here since we don't know IDs — instead bow toward the rendering's
  // natural "up" so sidebar cards (stacked vertically) curve outward into
  // the side, and office (roughly horizontal slots) curves upward.
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.max(1, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny =  dx / len;
  const bow = Math.min(60, len * 0.18);
  const cx = (x1 + x2) / 2 + nx * bow;
  const cy = (y1 + y2) / 2 + ny * bow;

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`);
  path.classList.add('message-trail-path');
  if (urgent) path.classList.add('urgent');
  svg.appendChild(path);

  setTimeout(() => path.remove(), TRAIL_TTL_MS + 100);
}
