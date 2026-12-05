<script lang="ts">
  import { theme, setTheme, type Theme } from '../../stores/theme';
  import { getTerminalOpacity, setTerminalOpacity } from '../../terminal';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  function pick(t: Theme): void {
    setTheme(t);
  }

  const s = $derived($strings);
  void $effectiveLocale;

  // Terminal opacity is owned by terminal.ts (one value shared by every pane,
  // persisted there); this pane only drives it. Read once on mount — nothing
  // else changes it while Settings is open.
  let opacity = $state(getTerminalOpacity());
  const opacityPct = $derived(Math.round(opacity * 100));

  // macOS fixes a window's opaqueness when it is created, so the slider can
  // cross 100% but the window cannot follow until the next launch. lib.rs
  // injects what it actually built with; say so rather than letting the user
  // drag the slider and watch nothing happen.
  const windowTransparent: boolean =
    (window as any).__CREW_WINDOW_TRANSPARENT__ === true;
  const needsRelaunch = $derived(opacity < 1 !== windowTransparent);

  function onOpacity(e: Event): void {
    opacity = Number((e.currentTarget as HTMLInputElement).value) / 100;
    setTerminalOpacity(opacity);
  }
</script>

<div class="settings-pane" data-pane="appearance">
  <div class="settings-section pane-section">
    <h3>{s.pane.appearance.themeTitle}</h3>
    <div class="settings-hint">
      {s.pane.appearance.themeHint}
    </div>
    <div class="theme-picker">
      <button
        type="button"
        class="theme-option"
        class:active={$theme === 'dark'}
        onclick={() => pick('dark')}
      >
        <div class="theme-preview theme-preview-dark">
          <div class="tp-bar tp-bg"></div>
          <div class="tp-bar tp-surface"></div>
          <div class="tp-bar tp-accent"></div>
        </div>
        <span class="theme-label">{s.pane.appearance.darkLabel}</span>
        {#if $theme === 'dark'}
          <span class="theme-check">✓</span>
        {/if}
      </button>
      <button
        type="button"
        class="theme-option"
        class:active={$theme === 'light'}
        onclick={() => pick('light')}
      >
        <div class="theme-preview theme-preview-light">
          <div class="tp-bar tp-bg"></div>
          <div class="tp-bar tp-surface"></div>
          <div class="tp-bar tp-accent"></div>
        </div>
        <span class="theme-label">{s.pane.appearance.lightLabel}</span>
        {#if $theme === 'light'}
          <span class="theme-check">✓</span>
        {/if}
      </button>
    </div>
  </div>

  <div class="settings-section pane-section">
    <h3>終端機透明度</h3>
    <div class="settings-hint">
      讓桌面透過終端機背景顯示。100% 為不透明。只影響終端機面板,側邊欄與設定維持原樣。
    </div>
    <div class="opacity-row">
      <input
        type="range"
        min="30"
        max="100"
        step="1"
        value={opacityPct}
        oninput={onOpacity}
        aria-label="終端機透明度"
      />
      <span class="opacity-value">{opacityPct}%</span>
    </div>
    {#if needsRelaunch}
      <div class="opacity-warn">
        {#if opacity < 1}
          視窗是以不透明模式啟動的,透明度要重開 Koolo Deck 才會生效。
        {:else}
          視窗仍在透明模式,重開 Koolo Deck 可以把這份繪圖成本省掉。
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .opacity-row {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 12px;
  }
  .opacity-row input[type='range'] { flex: 1; accent-color: var(--accent); }
  .opacity-warn {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    color: var(--fg-muted);
    font-size: 12px;
    line-height: 1.5;
  }
  .opacity-value {
    min-width: 44px;
    text-align: right;
    font: 12px ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--fg-muted);
  }
  .theme-picker {
    display: flex;
    gap: 10px;
    margin-top: 12px;
  }
  .theme-option {
    flex: 1;
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 8px;
    padding: 10px 12px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    transition: all 0.15s;
    position: relative;
    color: inherit;
    font-family: inherit;
  }
  .theme-option:hover {
    background: rgba(255, 255, 255, 0.04);
    border-color: rgba(255, 255, 255, 0.12);
  }
  .theme-option.active {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .theme-preview {
    width: 100%;
    height: 56px;
    border-radius: 6px;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overflow: hidden;
  }
  .theme-preview-dark {
    background: #0f1115;
    border: 1px solid rgba(255, 255, 255, 0.06);
  }
  .theme-preview-light {
    background: #ffffff;
    border: 1px solid rgba(0, 0, 0, 0.1);
  }
  .tp-bar { border-radius: 2px; height: 6px; }
  .theme-preview-dark .tp-bg { background: #161922; width: 100%; }
  .theme-preview-dark .tp-surface { background: #1c2030; width: 70%; }
  .theme-preview-dark .tp-accent { background: #4ea3ff; width: 30%; }
  .theme-preview-light .tp-bg { background: #f6f8fa; width: 100%; }
  .theme-preview-light .tp-surface { background: #eaeef2; width: 70%; }
  .theme-preview-light .tp-accent { background: #0969da; width: 30%; }
  .theme-label {
    font-size: 12px;
    font-weight: 500;
    color: var(--fg);
  }
  .theme-check {
    position: absolute;
    top: 6px;
    right: 8px;
    color: var(--accent);
    font-size: 12px;
  }
</style>
