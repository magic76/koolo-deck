<!--
  Read-only "view original plan" modal. Opens from PlanCard's [👁]
  button. Shows the goal + steps + workflow context as the plan was
  created — useful while the plan is mid-flight to remember WHAT was
  asked vs WHERE the team is. Edits are deliberately disabled here:
  changing a step's text after dispatch fired wouldn't propagate to
  the worker (they got their handoff context already), and silently
  letting it drift breeds confusion.
-->
<script lang="ts">
  import Modal from '../../components/Modal.svelte';
  import { fmtRelative, type Plan } from './store';
  import { t, strings } from '../../i18n/strings';

  let {
    plan,
    open = $bindable(false),
  }: {
    plan: Plan;
    open?: boolean;
  } = $props();

  const s = $derived($strings);

  function statusLabelLocalized(status: string): string {
    const labels = s.plans.statusLabels as Record<string, string>;
    return labels[status] ?? status;
  }

  function close(): void { open = false; }
</script>

<Modal bind:open title={s.plans.viewModalTitle} maxWidth="640px" onClose={close}>
  <div class="view-plan">
    <div class="view-plan-readonly-banner">
      {@html s.plans.readOnlyBanner(statusLabelLocalized(plan.status).toLowerCase())}
    </div>

    <h3 class="view-plan-goal">{plan.goal}</h3>

    <dl class="view-plan-meta">
      <dt>{s.plans.ownerLabel}</dt><dd>{plan.ownerRole}</dd>
      <dt>{s.plans.createdLabel}</dt><dd>{fmtRelative(plan.createdAt)} · {new Date(plan.createdAt).toLocaleString()}</dd>
      {#if plan.approvedAt}
        <dt>{s.plans.approvedLabel}</dt><dd>{fmtRelative(plan.approvedAt)}</dd>
      {/if}
      <dt>{s.plans.statusLabelField}</dt><dd>{statusLabelLocalized(plan.status)}</dd>
    </dl>

    {#if plan.userDescription}
      <section class="view-plan-section">
        <h4>{s.plans.userDescription}</h4>
        <pre class="view-plan-text">{plan.userDescription}</pre>
      </section>
    {/if}

    {#if plan.workflowSelections && plan.workflowSelections.length}
      <section class="view-plan-section">
        <h4>{s.plans.workflowSelections}</h4>
        <ul class="view-plan-workflows">
          {#each plan.workflowSelections as ws (ws.workflowId)}
            <li>
              <code>{ws.workflowId}</code>
              {#each Object.entries(ws.slotMap) as [slot, role]}
                <span class="view-plan-slot">{slot}=<code>{role}</code></span>
              {/each}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <section class="view-plan-section">
      <h4>{s.plans.stepsCount(plan.steps.length)}</h4>
      <ol class="view-plan-steps">
        {#each plan.steps as step (step.id)}
          <li class="view-plan-step">
            <div class="view-plan-step-head">
              <code class="view-plan-step-id">{step.id}</code>
              <span class="view-plan-step-arrow">→</span>
              <code class="view-plan-step-assignee">{step.assignee}</code>
              {#if step.appendedAt}
                <span class="view-plan-step-tag" title={`${s.plans.appendedMidFlowTitle} ${fmtRelative(step.appendedAt)} ${s.plans.appendedBy} ${step.createdBy || s.plans.unknown}`}>{s.plans.appendedTag}</span>
              {/if}
            </div>
            <div class="view-plan-step-summary">{step.summary}</div>
            {#if step.depends_on && step.depends_on.length}
              <div class="view-plan-step-deps">{s.plans.dependsOnLabel} {step.depends_on.join(', ')}</div>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  </div>

  {#snippet footer()}
    <button type="button" class="view-plan-close" onclick={close}>{s.plans.close}</button>
  {/snippet}
</Modal>

<style>
  .view-plan-readonly-banner {
    background: color-mix(in srgb, var(--warning) 18%, transparent);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 6px 10px;
    font-size: 11px;
    margin-bottom: 12px;
  }
  .view-plan-goal {
    margin: 0 0 8px;
    font-size: 14px;
    color: var(--fg);
    font-weight: 600;
    word-break: break-word;
  }
  .view-plan-meta {
    display: grid;
    grid-template-columns: 80px 1fr;
    gap: 4px 12px;
    font-size: 11px;
    margin: 0 0 14px;
  }
  .view-plan-meta dt { color: var(--fg-muted); }
  .view-plan-meta dd { color: var(--fg); margin: 0; }
  .view-plan-section { margin-top: 14px; }
  .view-plan-section h4 {
    margin: 0 0 6px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-muted);
    font-weight: 500;
  }
  .view-plan-text {
    background: var(--accent-soft);
    padding: 8px 10px;
    border-radius: 4px;
    font-size: 11.5px;
    color: var(--fg);
    white-space: pre-wrap;
    word-break: break-word;
    margin: 0;
  }
  .view-plan-workflows { list-style: none; padding: 0; margin: 0; font-size: 11.5px; color: var(--fg); }
  .view-plan-workflows li { padding: 3px 0; }
  .view-plan-slot { margin-left: 8px; color: var(--fg-muted); }
  .view-plan-steps { padding-left: 22px; margin: 0; }
  .view-plan-step { padding: 6px 0; border-bottom: 1px solid var(--border); }
  .view-plan-step:last-child { border-bottom: none; }
  .view-plan-step-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .view-plan-step-id { color: var(--fg); font-size: 11px; }
  .view-plan-step-arrow { color: var(--fg-faint); }
  .view-plan-step-assignee { color: var(--accent); font-size: 11px; }
  .view-plan-step-tag {
    background: color-mix(in srgb, var(--warning) 18%, transparent);
    color: var(--fg);
    font-size: 9.5px;
    padding: 1px 6px;
    border-radius: 8px;
    margin-left: 4px;
  }
  .view-plan-step-summary { color: var(--fg); font-size: 12px; margin-top: 3px; word-break: break-word; }
  .view-plan-step-deps { color: var(--fg-muted); font-size: 10px; margin-top: 2px; }
  .view-plan-close {
    background: var(--accent-soft);
    color: var(--fg);
    border: 1px solid var(--border);
    padding: 6px 14px;
    border-radius: 4px;
    cursor: pointer;
  }
  .view-plan-close:hover { background: var(--accent-soft); }
</style>
