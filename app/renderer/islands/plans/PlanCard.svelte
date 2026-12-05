<!--
  Single plan card — header (goal + meta + status badge + trash/restore/
  purge buttons), workflow-expected-participants chip row, per-status
  action bar (Approve/Edit/Discard for pending, Abort for
  approved/executing, nothing for finished), then the step list.

  Collapse state is per-plan and persisted via the store's `collapsedPlans`
  set (localStorage). Collapsing hides participants / actions / steps,
  and augments the meta line with an "N/M done" counter so progress is
  still readable at a glance.
-->
<script lang="ts">
  import {
    collapsedPlans,
    toggleCollapsed,
    fmtRelative,
    expectedParticipants,
    approvePlanAction,
    abortPlanAction,
    editDraftAction,
    deletePlanAction,
    undeletePlanAction,
    purgePlanAction,
    type Plan,
  } from './store';
  import PlanStepRow from './PlanStepRow.svelte';
  import ViewPlanModal from './ViewPlanModal.svelte';
  import { t, strings } from '../../i18n/strings';

  let { plan }: { plan: Plan } = $props();
  let viewOpen = $state(false);

  const s = $derived($strings);

  function statusLabelLocalized(status: string): string {
    const labels = s.plans.statusLabels as Record<string, string>;
    return labels[status] ?? status;
  }

  const collapsed = $derived($collapsedPlans.includes(plan.id));
  const participants = $derived(expectedParticipants(plan));
  const doneCount = $derived(plan.steps.filter((s) => s.status === 'done').length);
  const total = $derived(plan.steps.length);
  const pct = $derived(total > 0 ? Math.round((doneCount / total) * 100) : 0);
  const metaText = $derived(`by ${plan.ownerRole} · ${fmtRelative(plan.createdAt)}`);

  const isDraft = $derived(plan.status === 'pending');
  const isInflight = $derived(plan.status === 'approved' || plan.status === 'executing');
  const isDeleted = $derived(plan.status === 'deleted');

  function onToggleCollapse(): void { toggleCollapsed(plan.id); }

  // Child-button click handlers: stopPropagation to keep the
  // surrounding goalCol click (which toggles collapse) from firing.
  function onTrash(e: MouseEvent): void { e.stopPropagation(); deletePlanAction(plan.id, plan.status); }
  function onRestore(e: MouseEvent): void { e.stopPropagation(); undeletePlanAction(plan.id); }
  function onPurge(e: MouseEvent): void { e.stopPropagation(); purgePlanAction(plan.id); }
</script>

<div class="plan-card" class:plan-collapsed={collapsed} data-plan-id={plan.id}>
  <div class="plan-card-header">
    <!-- Goal column doubles as the collapse trigger — click anywhere
         on title/meta to toggle. Leading chevron glyph signals state;
         status badge + trash stay in headerRight with their own
         stopPropagation handlers. -->
    <div
        class="plan-goal-col hover-accent"
      title={collapsed ? s.plans.clickToExpand : s.plans.clickToCollapse}
      onclick={onToggleCollapse}
      onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggleCollapse(); } }}
      role="button"
      tabindex="0"
    >
      <div class="plan-goal">
        <span class="plan-collapse-chevron">{collapsed ? '▸' : '▾'}</span>{plan.goal}
      </div>
      <div class="plan-meta">{metaText}</div>
    </div>

    <div class="plan-card-header-right">
      <span class="plan-status {plan.status}">
        {#if plan.status === 'executing'}⚡ {/if}{statusLabelLocalized(plan.status)}
      </span>

      <button
        class="plan-view"
        title={s.plans.viewOriginalTitle}
        onclick={(e) => { e.stopPropagation(); viewOpen = true; }}
      >👁</button>

      {#if isDeleted}
        <button class="plan-restore" title={s.plans.restoreTitle} onclick={onRestore}>↩</button>
        <button class="plan-purge" title={s.plans.purgeTitle} onclick={onPurge}>🔥</button>
      {:else}
        <button
          class="plan-trash"
          title={s.plans.hideTitle}
          onclick={onTrash}
        >🗑</button>
      {/if}
    </div>
  </div>

  <div class="plan-progress-row">
    <span class="plan-progress-count">{doneCount}/{total} {s.plans.doneCount}</span>
    <div class="plan-progress-bar"><div class="plan-progress-fill" style="width:{pct}%"></div></div>
    <span class="plan-progress-pct">{pct}%</span>
  </div>

  <ViewPlanModal {plan} bind:open={viewOpen} />

  <!-- Workflow-declared participants chip row — preview of who the
       plan author tapped for at creation time. Read-only; to actually
       bring someone into the plan, use + Add step (which creates a
       real step, not a roster entry). -->
  {#if participants.size}
    <div class="plan-participants">
      <span class="plan-participants-label">{s.plans.expected}</span>
      {#each [...participants] as [role, labels] (role)}
        <span class="plan-participant-chip" title={labels.join(' · ')}>{role}</span>
      {/each}
    </div>
  {/if}

  {#if isDraft}
    <div class="plan-actions">
      <button class="approve" onclick={() => approvePlanAction(plan.id)}>{s.plans.approveDispatch}</button>
      <button class="edit" onclick={() => editDraftAction(plan)}>{s.plans.edit}</button>
      <button class="abort" onclick={() => abortPlanAction(plan.id)}>{s.plans.discard}</button>
    </div>
  {:else if isInflight}
    <div class="plan-actions">
      <button class="abort" onclick={() => abortPlanAction(plan.id)}>{s.plans.abort}</button>
    </div>
  {/if}

  <ul class="plan-steps">
    {#each plan.steps as step (step.id)}
      <PlanStepRow {step} allSteps={plan.steps} planId={plan.id} />
    {/each}
  </ul>
</div>
