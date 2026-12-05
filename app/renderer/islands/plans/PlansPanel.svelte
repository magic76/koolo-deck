<!--
  Plans panel — Crew right-panel's Plans tab. Header with three action
  buttons (+ New Plan, Show deleted toggle, Clear finished), the list
  of visible plan cards, and the empty-state message.

  The `+ New Plan` button is intentionally rendered WITHOUT an onclick:
  new-plan.ts's initNewPlanModal() attaches via addEventListener on
  the rendered DOM element, reusing the legacy `#btn-plans-new` id.
  Keep this button static (not inside any reactive block) so the DOM
  node it targets stays stable across reactive re-renders.
-->
<script lang="ts">
  import {
    visiblePlans, deletedCount, showDeleted,
    clearFinishedAction, toggleShowDeleted,
  } from './store';
  import PlanCard from './PlanCard.svelte';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
</script>

<div id="plans-panel-inline">
  <div id="plans-header">
    <span>{s.plans.panelTitle}</span>
    <div id="plans-header-actions">
      <!-- new-plan.ts wires this via addEventListener on the id; no
           Svelte onclick here, so the DOM node stays stable. -->
      <button
        id="btn-plans-new"
        title={s.plans.newPlanTitle}
      >{s.plans.newPlan}</button>

      <button
        id="btn-plans-show-deleted"
        title={s.plans.toggleDeletedTitle}
        class:active={$showDeleted}
        style:visibility={$deletedCount > 0 ? 'visible' : 'hidden'}
        onclick={toggleShowDeleted}
      >
        {$showDeleted ? `${s.plans.hideDeleted} (${$deletedCount})` : `${s.plans.showDeleted} (${$deletedCount})`}
      </button>

      <button
        id="btn-plans-clear-finished"
        title={s.plans.clearTitle}
        onclick={clearFinishedAction}
      >✗ {s.plans.clear}</button>
    </div>
  </div>

  <div id="plans-list">
    {#each $visiblePlans as plan (plan.id)}
      <PlanCard {plan} />
    {/each}
  </div>

  {#if $visiblePlans.length === 0}
    <div id="plans-empty">{s.plans.emptyState}</div>
  {/if}
</div>
