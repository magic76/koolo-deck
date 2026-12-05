<script lang="ts">
  import { onDestroy } from 'svelte';
  import { subscribe as subscribeWs } from '../../stores/ws';

  let open = $state(false);
  let html = $state('');
  let title = $state('');
  let role = $state('');
  let component = $state('');
  let props: any = $state(null);
  let iframeEl: HTMLIFrameElement | null = $state(null);

  // Drag state — header is the drag handle.
  let pos = $state({ x: 0, y: 0 });
  let dragging = $state(false);
  let dragOffset = { dx: 0, dy: 0 };

  function show(payload: { html: string; title: string; role: string; component: string; props: any }) {
    html = payload.html;
    title = payload.title || '';
    role = payload.role || '';
    component = payload.component || '';
    props = payload.props || null;
    open = true;
    // Default: center-ish on screen.
    pos = { x: Math.max(20, (window.innerWidth - 720) / 2), y: Math.max(20, (window.innerHeight - 540) / 2) };
    if (component === '' && html) {
      setTimeout(() => { if (iframeEl) iframeEl.srcdoc = html; }, 0);
    }
  }

  function close() {
    open = false;
    html = '';
    title = '';
    role = '';
    component = '';
    props = null;
    if (iframeEl) iframeEl.srcdoc = '';
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) close();
  }

  function startDrag(e: MouseEvent) {
    if ((e.target as HTMLElement).closest('button')) return;
    dragging = true;
    dragOffset = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    e.preventDefault();
  }

  function onDragMove(e: MouseEvent) {
    if (!dragging) return;
    pos = {
      x: Math.max(0, Math.min(window.innerWidth - 100, e.clientX - dragOffset.dx)),
      y: Math.max(0, Math.min(window.innerHeight - 40, e.clientY - dragOffset.dy)),
    };
  }

  function endDrag() { dragging = false; }

  function chartMax(): number {
    if (!props?.values) return 1;
    return Math.max(...props.values, 1);
  }
  function barHeights(): number[] {
    if (!props?.values) return [];
    const max = chartMax();
    return props.values.map((v: number) => (v / max) * 160);
  }
  function linePath(): string {
    if (!props?.values) return '';
    const max = chartMax();
    const n = props.values.length;
    if (n === 0) return '';
    const stepX = n > 1 ? 360 / (n - 1) : 0;
    return props.values.map((v: number, i: number) => {
      const x = 20 + i * stepX;
      const y = 180 - (v / max) * 160;
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(' ');
  }
  function pieArcs(): { d: string; fill: string }[] {
    if (!props?.values) return [];
    const total = props.values.reduce((a: number, b: number) => a + b, 0) || 1;
    const colors = ['#4a9', '#f4a', '#9cf', '#fa4', '#a4f', '#4fa'];
    let angle = -Math.PI / 2;
    return props.values.map((v: number, i: number) => {
      const slice = (v / total) * Math.PI * 2;
      const x1 = 100 + 80 * Math.cos(angle);
      const y1 = 100 + 80 * Math.sin(angle);
      const x2 = 100 + 80 * Math.cos(angle + slice);
      const y2 = 100 + 80 * Math.sin(angle + slice);
      const large = slice > Math.PI ? 1 : 0;
      const d = `M 100 100 L ${x1.toFixed(1)} ${y1.toFixed(1)} A 80 80 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
      angle += slice;
      return { d, fill: colors[i % colors.length] };
    });
  }

  const unsubIpc = (window as any).crewDeckAPI?.onCardShow?.(show);
  const unsubWs = subscribeWs('card:show', (payload) => {
    show({
      html: typeof payload.html === 'string' ? payload.html : '',
      title: typeof payload.title === 'string' ? payload.title : '',
      role: typeof payload.role === 'string' ? payload.role : '',
      component: typeof payload.component === 'string' ? payload.component : '',
      props: payload.props ?? null,
    });
  });
  onDestroy(() => {
    unsubIpc?.();
    unsubWs();
  });
</script>

<svelte:window
  onkeydown={onKeydown}
  onmousemove={onDragMove}
  onmouseup={endDrag}
/>

{#if open}
  <div
    class="card-modal"
    style="left: {pos.x}px; top: {pos.y}px;"
    class:dragging
    role="dialog"
    aria-modal="false"
  >
    <div class="card-modal-head" onmousedown={startDrag}>
      <div class="card-modal-head-titles">
        {#if role}<span class="card-modal-role">{role}</span>{/if}
        <span class="card-modal-title">{title || (role ? '' : 'Card')}</span>
      </div>
      <button type="button" class="card-modal-close" onclick={close} title="Close (Esc)">×</button>
    </div>
    <div class="card-modal-body">
      {#if component === 'image' && props?.src}
        <div class="image-wrap">
          <img src={props.src} alt={props.alt || ''} />
          {#if props.caption}<p class="image-caption">{props.caption}</p>{/if}
        </div>
      {:else if component === 'chart' && props?.type === 'bar'}
        <svg viewBox="0 0 400 200" class="chart-svg" preserveAspectRatio="xMidYMid meet">
          {#each barHeights() as h, i}
            <rect x={20 + i * 36} y={180 - h} width="28" height={h} fill="#4a9" rx="2" />
            {#if props?.labels?.[i]}
              <text x={34 + i * 36} y="196" text-anchor="middle" font-size="10" fill="#888">{props.labels[i]}</text>
            {/if}
            <text x={34 + i * 36} y={174 - h} text-anchor="middle" font-size="9" fill="#ddd">{props.values[i]}</text>
          {/each}
        </svg>
      {:else if component === 'chart' && props?.type === 'line'}
        <svg viewBox="0 0 400 200" class="chart-svg" preserveAspectRatio="xMidYMid meet">
          <path d={linePath()} fill="none" stroke="#4a9" stroke-width="2" />
          {#each props?.values ?? [] as v, i}
            {#if props?.labels?.[i]}
              <text x={20 + (props.values.length > 1 ? i * 360 / (props.values.length - 1) : 0)} y="196" text-anchor="middle" font-size="10" fill="#888">{props.labels[i]}</text>
            {/if}
          {/each}
        </svg>
      {:else if component === 'chart' && props?.type === 'pie'}
        <svg viewBox="0 0 200 200" class="chart-svg" preserveAspectRatio="xMidYMid meet">
          {#each pieArcs() as arc}
            <path d={arc.d} fill={arc.fill} stroke="#1a1a1a" stroke-width="1" />
          {/each}
        </svg>
        {#if props?.labels}
          <div class="pie-legend">
            {#each pieArcs() as arc, i}
              <span class="pie-legend-item"><span class="pie-dot" style="background:{arc.fill}"></span>{props.labels[i]}</span>
            {/each}
          </div>
        {/if}
      {:else if html}
        <iframe bind:this={iframeEl} sandbox="allow-scripts" title="card content"></iframe>
      {:else}
        <div class="card-error">
          {#if component && !props}
            Missing props for component "{component}". Pass props object with required fields.
          {:else if component === 'image' && !props?.src}
            Image component requires props.src (URL).
          {:else if component === 'chart' && !props?.type}
            Chart component requires props.type ("bar" | "line" | "pie" | "scatter").
          {:else if !component && !html}
            Pass either component + props OR html.
          {:else}
            Unsupported component or missing props.
          {/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .card-modal {
    position: fixed;
    width: min(720px, 90vw);
    height: min(540px, 88vh);
    background: var(--panel-bg, var(--bg-elev-2, #1e1e1e));
    border: 1px solid var(--border-strong, #444);
    border-radius: 10px;
    box-shadow: 0 16px 48px rgba(0, 0, 0, 0.7);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    z-index: 1000;
    animation: pop-in 0.18s ease-out;
    pointer-events: auto;
  }
  .card-modal.dragging { user-select: none; cursor: grabbing; }
  @keyframes pop-in { from { transform: scale(0.96); opacity: 0; } to { transform: scale(1); opacity: 1; } }
  .card-modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 14px;
    border-bottom: 1px solid var(--border, #333);
    cursor: grab;
    user-select: none;
  }
  .card-modal-head:active { cursor: grabbing; }
  .card-modal-head-titles { display: flex; flex-direction: column; gap: 1px; }
  .card-modal-role {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--accent, #9cf);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .card-modal-title { font-size: 13px; font-weight: 600; color: var(--fg, #ddd); }
  .card-modal-close {
    background: none;
    border: none;
    color: var(--fg-faint, #888);
    cursor: pointer;
    font-size: 18px;
    line-height: 1;
    padding: 2px 8px;
  }
  .card-modal-close:hover { color: var(--fg, #ddd); }
  .card-modal-body { flex: 1; overflow: auto; display: flex; flex-direction: column; }
  .card-modal-body iframe { flex: 1; border: none; width: 100%; background: #fff; }
  .image-wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 16px; gap: 8px; background: #1a1a1a; flex: 1; }
  .image-wrap img { max-width: 100%; max-height: 80%; object-fit: contain; border-radius: 4px; }
  .image-caption { font-size: 12px; color: #888; text-align: center; margin: 0; }
  .chart-svg { width: 100%; height: auto; max-height: 400px; flex: 1; }
  .pie-legend { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 14px; justify-content: center; }
  .pie-legend-item { display: flex; align-items: center; gap: 4px; font-size: 11px; color: #ddd; }
  .pie-dot { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
  .card-error { padding: 24px; text-align: center; color: var(--danger, #fa4); font-size: 13px; }
</style>
