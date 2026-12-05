<!--
  Single plan-step row rendered as a tree node — vertical branch line +
  horizontal connector via ::before/::after on the <li>. Inside sits a
  step card with status-specific left border, a gradient status icon
  (spinning ring for running), step id, assignee chip, status tag,
  summary, inline narrative cards (dispatch/reply), depends-on chips,
  appended-by footer, and error card.

  The Mark-done action uses the same updateStepStatus path as a real
  report_done so the plan-level rollup still fires.
-->
<script lang="ts">
  import {
    formatStepId, markStepDoneAction,
    type PlanStep, type PlanStepStatus,
  } from './store';
  import { t, strings } from '../../i18n/strings';

  let {
    step,
    allSteps,
    planId,
  }: {
    step: PlanStep;
    allSteps: readonly PlanStep[];
    planId: string;
  } = $props();

  const s = $derived($strings);

  function statusLabelLocalized(status: PlanStepStatus): string {
    const labels = s.plans.statusLabels as Record<string, string>;
    return labels[status] ?? status;
  }

  const glyphs: Record<PlanStepStatus, string> = {
    pending: '·',
    dispatched: '➤',
    running: '◉',
    done: '✓',
    failed: '✗',
    skipped: '—',
  };

  const terminalStatuses: ReadonlySet<PlanStepStatus> = new Set(['done', 'failed', 'skipped']);
  const canMarkDone = $derived(!terminalStatuses.has(step.status));

  function onMarkDone(e: MouseEvent): void {
    e.stopPropagation();
    markStepDoneAction(planId, step.id);
  }
</script>

<li class="plan-step" data-step-id={step.id}>
  <div class="step-card {step.status}">
    <div class="step-head">
      <div class="step-icon {step.status}" title={statusLabelLocalized(step.status)}>
        {glyphs[step.status]}
      </div>
      <span class="step-id" title={step.id}>{formatStepId(step.id, allSteps)}</span>
      <span class="step-assignee">{step.assignee}</span>
      <span class="step-status-tag status-tag-{step.status}">{statusLabelLocalized(step.status)}</span>
      {#if canMarkDone}
        <button
          type="button"
          class="plan-step-mark-done"
          title={s.plans.markDoneTitle}
          onclick={onMarkDone}
        >{s.plans.markDone}</button>
      {/if}
    </div>

    <div class="step-summary">{step.summary}</div>

    {#if step.dispatchSummary && step.dispatchSummary !== step.summary}
      <div class="step-narrative dispatch" title={s.plans.dispatchSummaryTitle}>
        ➤ {step.dispatchSummary}
      </div>
    {/if}
    {#if step.replySummary}
      <div class="step-narrative reply" title={s.plans.replySummaryTitle}>
        ✓ {step.replySummary}
      </div>
    {/if}

    {#if step.depends_on && step.depends_on.length}
      <div class="step-deps" title="Raw ids: {step.depends_on.join(', ')}">
        {s.plans.dependsOn}
        {#each step.depends_on as depId (depId)}
          <span class="step-dep-chip">{formatStepId(depId, allSteps)}</span>
        {/each}
      </div>
    {/if}

    {#if step.appendedAt}
      <div
        class="step-appended"
        title={`${s.plans.appendedMidFlowTitle} ${new Date(step.appendedAt).toLocaleString()}`}
      >{s.plans.appendedBy} {step.createdBy || s.plans.unknown}</div>
    {/if}

    {#if step.error}
      <div class="step-error">error: {step.error}</div>
    {/if}
  </div>
</li>
