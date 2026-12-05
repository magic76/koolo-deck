<script lang="ts">
  import { theme, setTheme, type Theme } from '../../stores/theme';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  function pick(t: Theme): void {
    setTheme(t);
  }

  const s = $derived($strings);
  void $effectiveLocale;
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
</div>

<style>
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
