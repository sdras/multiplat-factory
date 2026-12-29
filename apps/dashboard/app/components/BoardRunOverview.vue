<script setup lang="ts">
import type { RunView } from '@mpf/core/reducer'
import type { Stage } from '@mpf/core/schemas'
const props = defineProps<{
  view: RunView
  connected: boolean
  workerActive: boolean
  hydrating?: boolean
  lastEventAt?: string
  elapsed: string
  acting?: boolean
}>()
const emit = defineEmits<{
  action: [path: string]
  openTechnical: []
  topup: [payload: { budgetUsd?: number; addUsd?: number; resume: boolean }]
}>()
const run = computed(() => props.view.run!)
const isTerminal = computed(() => TERMINAL_RUN.has(run.value.status))
const budgetStage = computed(() =>
  props.view.stages.find(
    (s) =>
      s.error?.class === 'budget-exhausted' &&
      (s.status === 'paused' || s.status === 'blocked' || s.status === 'failed'),
  ),
)
const spentCap = computed(() => run.value.costUsd >= run.value.options.budgetUsd)
const atBudgetCap = computed(
  () => Boolean(budgetStage.value) || (run.value.status === 'paused' && spentCap.value),
)
const shouldResumeOnTopUp = computed(
  () => run.value.status === 'paused' || Boolean(budgetStage.value),
)
const baseCap = computed(() => Math.max(run.value.options.budgetUsd, run.value.costUsd))
const headroom = computed(() => Math.max(0, Math.floor((500 - baseCap.value) * 100) / 100))
const canShowBudgetForm = computed(
  () => (!isTerminal.value || Boolean(budgetStage.value)) && headroom.value > 0,
)
const quickAdds = computed(() => [15, 30, 50].filter((d) => d <= headroom.value))
const addAmount = ref(20)
watch(headroom, (h) => {
  if (h > 0 && addAmount.value > h) addAmount.value = Math.max(1, Math.floor(h))
})
const canTopUp = computed(
  () =>
    !props.acting &&
    Number.isFinite(addAmount.value) &&
    addAmount.value > 0 &&
    addAmount.value <= headroom.value,
)
function addBudget(delta: number) {
  if (props.acting || delta <= 0 || delta > headroom.value) return
  emit('topup', { addUsd: delta, resume: shouldResumeOnTopUp.value })
}
function submitTopUp() {
  if (!canTopUp.value) return
  addBudget(addAmount.value)
}
const done = computed(() => props.view.stages.filter(isStageComplete).length)
const latest = computed(
  () =>
    props.view.stages.find((s) => s.status === 'running') ??
    props.view.stages.find((s) => s.status === 'waiting_human'),
)
const lanes = computed(() =>
  run.value.targets.map((target) => {
    const stages = props.view.stages.filter((s) => s.target === target)
    return {
      target,
      stages,
      done: stages.filter(isStageComplete).length,
      status: groupStatus(stages),
    }
  }),
)
/** A lane or step status in the board's words. */
const STEP_LABELS: Record<string, string> = {
  succeeded: 'Done',
  skipped: 'Skipped',
  running: 'In progress',
  waiting_human: 'Needs your input',
  paused: 'Paused',
  failed: 'Failed',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
  queued: 'Up next',
  pending: 'Up next',
}
const LANE_LABELS: Record<string, string> = {
  ...STEP_LABELS,
  succeeded: 'Build complete',
  failed: 'Needs attention',
  blocked: 'Needs attention',
}
type StepState = 'done' | 'live' | 'needs' | 'bad' | 'next'
function stepState(s: Stage): StepState {
  if (isUnreachableStage(s)) return 'bad'
  if (isStageComplete(s)) return 'done'
  if (s.status === 'running') return 'live'
  if (s.status === 'waiting_human' || s.status === 'paused') return 'needs'
  if (s.status === 'failed' || s.status === 'blocked' || s.status === 'cancelled') return 'bad'
  return 'next'
}
function stepNote(s: Stage): string {
  const note = isUnreachableStage(s)
    ? 'Blocked upstream'
    : (STEP_LABELS[s.status] ?? statusLabel(s.status))
  return s.costUsd > 0 ? `${note} · ${money(s.costUsd)}` : note
}
const { now } = useClock(5_000)
const isOrphaned = computed(
  () => (run.value.status === 'running' || run.value.status === 'queued') && !props.workerActive,
)
const lastEventAgeSec = computed(() => {
  if (!props.lastEventAt) return undefined
  return Math.max(0, Math.floor((now.value - new Date(props.lastEventAt).getTime()) / 1000))
})
const activityIndicator = computed(() => {
  if (!props.connected) return { status: 'warn', label: 'Reconnecting to server…' }
  if (run.value.status === 'running' || run.value.status === 'queued') {
    if (!props.workerActive) return { status: 'warn', label: 'Worker not running' }
    const age = relativeAge(props.lastEventAt, now.value)
    if (lastEventAgeSec.value !== undefined && lastEventAgeSec.value >= 120) {
      return { status: 'running', label: `Working · waiting on model (${age})` }
    }
    return { status: 'running', label: `Working · last update ${age}` }
  }
  if (run.value.status === 'paused') return { status: 'paused', label: 'Stopped · not spending' }
  if (props.hydrating) return { status: 'pending', label: 'Loading history…' }
  return { status: 'ok', label: 'Server connected' }
})
/** The last things that happened, newest first, read off the stages' own timestamps so no log needs opening. */
const activity = computed(() =>
  props.view.stages
    .filter((s) => s.startedAt)
    .map((s) => {
      const at = s.endedAt ?? s.startedAt!
      const name = `${boardStage[s.kind] ?? s.kind}${s.target ? ` · ${boardPlatform[s.target]}` : ''}`
      const label = STEP_LABELS[s.status] ?? statusLabel(s.status)
      const what = s.error?.message ? `${label}: ${s.error.message}` : label
      return { id: s.id, at, text: `${name}: ${what.toLowerCase()}` }
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 5),
)
const statusDescription = computed(() => {
  if (isOrphaned.value) {
    return 'No worker is currently driving this build. Resume it below to pick up where it stopped.'
  }
  return {
    queued: 'Waiting to start. Progress will appear here when the run begins.',
    running:
      'The factory is actively working on this build. You can follow each platform below or pause anytime.',
    succeeded:
      'The build is complete. Review the test results and any reported differences before publishing.',
    partial: 'Some platforms did not finish. Review their results and the details below.',
    failed:
      'The run stopped because a step failed. Open the details below to review the error and available controls.',
    waiting_human: 'The run needs your input. Review the request below to continue.',
    paused: atBudgetCap.value
      ? 'The build stopped at its spending limit and is not running. Add budget to continue.'
      : 'The build is paused and not running. Click Resume whenever you’re ready to continue.',
    cancelled: 'The run was cancelled. Its results and logs are still available below.',
  }[run.value.status]
})
</script>
<template>
  <BoardHero
    title="Build progress"
    :description="`${projectName(run.source.locator)}. ${statusDescription}`"
    art="progress"
  />
  <div class="board-toolbar board-run-toolbar">
    <div class="row">
      <StatusLamp
        :status="isOrphaned ? 'paused' : run.status"
        :label="isOrphaned ? 'Not running' : boardStatus[run.status]"
      /><span v-if="run.options.fake" class="tag">Demo run</span
      ><StatusLamp :status="activityIndicator.status" :label="activityIndicator.label" />
    </div>
    <div class="row">
      <button
        v-if="run.status === 'running' && workerActive"
        class="btn"
        type="button"
        :disabled="acting"
        @click="emit('action', '/pause')"
      >
        <UiIcon name="pause" />Pause</button
      ><button
        v-if="(run.status === 'paused' || isOrphaned) && !spentCap"
        class="btn primary"
        type="button"
        :disabled="acting"
        @click="emit('action', '/resume')"
      >
        <UiIcon name="play" />Resume</button
      ><NuxtLink :to="`/runs/${run.id}/tests`" class="btn">Tests &amp; previews</NuxtLink
      ><NuxtLink
        :to="`/runs/${run.id}/release`"
        class="btn"
        :class="{ primary: run.status === 'succeeded' || run.status === 'partial' }"
        >Release checklist<UiIcon name="arrow-right"
      /></NuxtLink>
    </div>
  </div>
  <slot name="banners" />
  <div class="board-columns board-build-summary">
    <section class="board-card">
      <div class="board-toolbar">
        <h2>Platform progress</h2>
        <span class="hint">{{ done }} / {{ view.stages.length }} steps</span>
      </div>
      <progress :value="done" :max="view.stages.length || 1" aria-label="Build stages complete" />
      <p v-if="latest" class="hint">
        Now: {{ boardStage[latest.kind] ?? latest.kind
        }}{{ latest.target ? ' · ' + boardPlatform[latest.target] : '' }}
      </p>
      <div v-for="lane in lanes" :key="lane.target" class="board-lane">
        <div class="board-toolbar">
          <strong>{{ boardPlatform[lane.target] }}</strong
          ><StatusLamp
            :status="lane.status"
            :label="LANE_LABELS[lane.status] ?? statusLabel(lane.status)"
          />
        </div>
        <progress
          :value="lane.done"
          :max="lane.stages.length || 1"
          :aria-label="`${boardPlatform[lane.target]} progress`"
        />
        <p class="hint">
          {{
            lane.stages.length
              ? `${lane.done} of ${lane.stages.length} steps complete`
              : 'Waiting for the build plan'
          }}
        </p>
        <ol v-if="lane.stages.length" class="board-lane-steps">
          <li v-for="s in lane.stages" :key="s.id" :data-state="stepState(s)">
            <b>
              <UiIcon v-if="stepState(s) === 'done'" name="check" :size="12" />
              <UiIcon v-else-if="stepState(s) === 'bad'" name="x" :size="12" />
              <span
                v-else
                class="lamp"
                :class="{ live: stepState(s) === 'live', hollow: stepState(s) === 'next' }"
              />
              {{ boardStage[s.kind] ?? s.kind }}
            </b>
            <span class="board-step-note">{{ stepNote(s) }}</span>
          </li>
        </ol>
      </div>
    </section>
    <aside class="board-aside">
      <section class="board-card">
        <h2>Run budget</h2>
        <h2 class="board-serif">
          {{ money(run.costUsd) }}
          <span class="hint">of {{ money(run.options.budgetUsd, 0) }}</span>
        </h2>
        <progress :value="run.costUsd" :max="run.options.budgetUsd" aria-label="Run budget used" />
        <p class="hint">
          {{
            atBudgetCap
              ? 'Paused at your spending limit. Add budget below to resume right where it stopped.'
              : 'Work stops at your run limit. Add more budget (up to $500 total) at any time.'
          }}
        </p>
        <div v-if="canShowBudgetForm" class="stack" style="gap: 10px">
          <div v-if="quickAdds.length" class="row" style="gap: 6px">
            <button
              v-for="delta in quickAdds"
              :key="delta"
              type="button"
              class="btn"
              :class="{ primary: shouldResumeOnTopUp && delta === 30 }"
              :disabled="acting"
              @click="addBudget(delta)"
            >
              +${{ delta }}
            </button>
          </div>
          <form class="board-budget-form" @submit.prevent="submitTopUp">
            <label :for="`board-topup-${run.id}`" class="sr-only">Add budget (USD)</label>
            <span class="mono small muted">+$</span>
            <input
              :id="`board-topup-${run.id}`"
              v-model.number="addAmount"
              type="number"
              min="1"
              :max="headroom"
              step="1"
              :disabled="acting"
            />
            <button
              type="submit"
              class="btn"
              :class="{ primary: shouldResumeOnTopUp && !quickAdds.includes(30) }"
              :disabled="!canTopUp"
            >
              {{ shouldResumeOnTopUp ? 'Add & resume' : 'Add budget' }}
            </button>
          </form>
          <p v-if="canTopUp" class="hint small">New limit: {{ money(baseCap + addAmount, 0) }}</p>
        </div>
        <div class="board-toolbar small">
          <span>Elapsed</span><span>{{ elapsed }}</span>
        </div>
        <NuxtLink class="inline small" :to="`/runs/${run.id}/plan`">Review the plan</NuxtLink>
      </section>
      <section class="board-card">
        <h2>Recent activity</h2>
        <ol v-if="activity.length" class="board-activity">
          <li v-for="t in activity" :key="t.id">
            <time :datetime="t.at">{{ when(t.at, now) }}</time
            ><span>{{ t.text }}</span>
          </li>
        </ol>
        <p v-else class="hint">Nothing recorded for this run yet.</p>
        <button type="button" class="inline small board-link-btn" @click="emit('openTechnical')">
          Open the technical log
        </button>
      </section>
    </aside>
  </div>
</template>
