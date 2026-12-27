<script setup lang="ts">
import { STAGE_CATALOG } from '@mpf/core/stages'
import type { RunView } from '@mpf/core/reducer'
import type { TestResult } from '@mpf/core/schemas'

const props = defineProps<{
  id: string
  view: RunView
  acting: boolean
  workerActive?: boolean
  actionError?: string
}>()
const emit = defineEmits<{
  answer: [payload: { choice: string; note?: string }]
  topup: [payload: { budgetUsd?: number; addUsd?: number; resume: boolean }]
  resume: []
  dismissError: []
}>()

const note = ref('')
const confirmingReject = ref(false)
const customAdd = ref(20)
const api = useApi()

const run = computed(() => props.view.run!)
const budgetStage = computed(() =>
  props.view.stages.find(
    (s) =>
      s.error?.class === 'budget-exhausted' &&
      (s.status === 'paused' || s.status === 'blocked' || s.status === 'failed'),
  ),
)
const needsBudget = computed(
  () =>
    Boolean(budgetStage.value) ||
    (run.value.status === 'paused' && run.value.costUsd >= run.value.options.budgetUsd),
)
const orphanedRunning = computed(
  () =>
    (run.value.status === 'running' || run.value.status === 'queued') &&
    props.workerActive === false,
)
const pausedNoBudgetIssue = computed(
  () => run.value.status === 'paused' && !needsBudget.value && !props.view.pending,
)
const wasInterrupted = computed(() => /interrupted|stopped/i.test(props.view.pauseReason ?? ''))
const baseCap = computed(() => Math.max(run.value.options.budgetUsd, run.value.costUsd))
const headroom = computed(() => Math.max(0, Math.floor((500 - baseCap.value) * 100) / 100))
const quickAdds = computed(() => [15, 30, 50].filter((d) => d <= headroom.value))
const canCustomAdd = computed(
  () =>
    !props.acting &&
    Number.isFinite(customAdd.value) &&
    customAdd.value > 0 &&
    customAdd.value <= headroom.value,
)
function addBudget(addUsd: number) {
  if (props.acting || addUsd <= 0 || addUsd > headroom.value) return
  emit('topup', { addUsd, resume: true })
}
const pendingTitle = computed(() => {
  const s = props.view.pending?.stageId
    ? props.view.stages.find((x) => x.id === props.view.pending?.stageId)
    : undefined
  return s ? `${STAGE_CATALOG[s.kind].title}${s.target ? ` · ${s.target}` : ''}` : 'this run'
})
const pendingLines = computed(() => reasonLines(props.view.pending?.reason ?? ''))
const pendingAboutTests = computed(() =>
  (props.view.pending?.reason ?? '').startsWith('Tests for '),
)
const ownTests = computed(() => {
  const byKind = new Map<string, TestResult>()
  for (const t of props.view.tests) if (t.target === 'source') byKind.set(t.kind, t)
  return [...byKind.values()]
    .map((t) => `${t.status} ${t.summary.passed}/${t.summary.total}`)
    .join(' · ')
})
const acceptedDeviations = computed(() =>
  props.view.stages
    .filter((s) => s.kind === 'critique')
    .map((s) => ({ target: s.target ?? '', items: deviationTexts(s.result?.acceptedDeviations) }))
    .filter((d) => d.items.length),
)
function deviationTexts(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  return list
    .map((d) => {
      if (typeof d === 'string') return d
      const desc = (d as { description?: unknown } | null)?.description
      return typeof desc === 'string' ? desc : ''
    })
    .filter(Boolean)
}
const partialFlows = computed(() =>
  Object.entries(props.view.partialFlows)
    .filter(([, ids]) => ids.length)
    .map(([target, ids]) => ({ target, ids })),
)
const readmes = computed(() => [
  ...new Map(
    props.view.artifacts
      .filter((a) => a.kind === 'port-readme')
      .map((a) => [String(a.meta.target ?? ''), a]),
  ).values(),
])
const resultTone = computed(() =>
  run.value.status === 'succeeded' ? 'good' : run.value.status === 'failed' ? 'bad' : '',
)
const artifactUrl = (aid: string) => `${api.base}/runs/${props.id}/artifacts/${aid}/content`

watch(
  () => props.view.pending?.stageId,
  () => {
    confirmingReject.value = false
    note.value = ''
  },
)

function choose(choiceId: string) {
  if (choiceId === 'reject' && !confirmingReject.value) {
    confirmingReject.value = true
    return
  }
  confirmingReject.value = false
  emit('answer', { choice: choiceId, note: note.value.trim() || undefined })
}
</script>

<template>
  <section
    v-if="orphanedRunning"
    class="callout tall"
    role="region"
    aria-label="Worker not running"
    style="margin-bottom: 16px"
  >
    <span class="lamp live" />
    <div class="stack body-col">
      <span class="head">Build is not actively running</span>
      <span class="body reason">
        No worker is currently driving this build (for example after a server restart or laptop
        sleep). Click Resume to pick up right where it left off.
      </span>
    </div>
    <div class="row actions">
      <button type="button" class="btn primary" :disabled="acting" @click="emit('resume')">
        <UiIcon name="play" />Resume build
      </button>
    </div>
  </section>

  <section
    v-else-if="pausedNoBudgetIssue"
    class="callout tall"
    role="region"
    aria-label="Build paused"
    style="margin-bottom: 16px"
  >
    <span class="lamp" />
    <div class="stack body-col">
      <span class="head">{{ wasInterrupted ? 'Build interrupted' : 'Build paused' }}</span>
      <span class="body reason">
        {{
          view.pauseReason ||
          'This build is paused and not spending budget. Resume whenever you are ready.'
        }}
      </span>
    </div>
    <div class="row actions">
      <button type="button" class="btn primary" :disabled="acting" @click="emit('resume')">
        <UiIcon name="play" />Resume build
      </button>
    </div>
  </section>

  <section
    v-if="needsBudget"
    class="callout tall"
    role="region"
    aria-label="Budget limit reached"
    style="margin-bottom: 16px"
  >
    <span class="lamp live" />
    <div class="stack body-col">
      <span class="head"
        >Budget limit reached{{
          budgetStage
            ? ` · ${STAGE_CATALOG[budgetStage.kind].title}${budgetStage.target ? ` (${budgetStage.target})` : ''}`
            : ''
        }}</span
      >
      <span class="body reason">
        Spent {{ money(run.costUsd) }} of {{ money(run.options.budgetUsd, 0) }}.
        {{
          headroom > 0
            ? 'Add budget below to pick up right where work stopped.'
            : 'This run has reached the $500 per-run ceiling.'
        }}
      </span>
    </div>
    <div v-if="headroom > 0" class="row actions">
      <button
        v-for="delta in quickAdds"
        :key="delta"
        type="button"
        class="btn"
        :class="{ primary: delta === 30 || (quickAdds.length === 1 && delta === quickAdds[0]) }"
        :disabled="acting"
        @click="addBudget(delta)"
      >
        +${{ delta }} &amp; resume
      </button>
      <form class="row" style="gap: 6px; flex-wrap: nowrap" @submit.prevent="addBudget(customAdd)">
        <label :for="`banner-add-${id}`" class="sr-only">Custom amount to add (USD)</label>
        <span class="mono small muted">+$</span>
        <input
          :id="`banner-add-${id}`"
          v-model.number="customAdd"
          type="number"
          min="1"
          :max="headroom"
          step="1"
          :disabled="acting"
          style="width: 78px"
        />
        <button type="submit" class="btn" :disabled="!canCustomAdd">Add &amp; resume</button>
      </form>
    </div>
  </section>

  <section
    v-if="view.pending"
    class="callout tall"
    role="region"
    aria-label="Decision needed"
    style="margin-bottom: 16px"
  >
    <span class="lamp live" />
    <div class="stack body-col">
      <span class="head">Decision needed · {{ pendingTitle }}</span>
      <span class="body reason">{{ pendingLines[0] }}</span>
      <span v-if="pendingLines[1]" class="body reason dim">{{ pendingLines[1] }}</span>
      <NuxtLink v-if="pendingAboutTests" :to="`/runs/${id}/tests`" class="inline small"
        >Failing cases</NuxtLink
      >
    </div>
    <div class="row actions">
      <label :for="`decision-note-${id}`" class="sr-only">Optional note for the worker</label>
      <input
        :id="`decision-note-${id}`"
        v-model="note"
        type="text"
        placeholder="Optional note for the worker"
        :disabled="acting"
        style="width: min(300px, 100%)"
      />
      <template v-for="(c, i) in view.pending.choices" :key="c.id">
        <template v-if="c.id === 'reject' && confirmingReject">
          <button type="button" class="btn danger" :disabled="acting" @click="choose(c.id)">
            Confirm reject &amp; cancel
          </button>
          <button type="button" class="btn" :disabled="acting" @click="confirmingReject = false">
            Keep waiting
          </button>
        </template>
        <button
          v-else
          type="button"
          class="btn"
          :class="{ primary: i === 0 }"
          :disabled="acting"
          @click="choose(c.id)"
        >
          {{ c.label }}
        </button>
      </template>
    </div>
  </section>

  <section v-if="run.summary" class="callout tall" :class="resultTone" style="margin-bottom: 16px">
    <span class="lamp" />
    <div class="stack body-col">
      <span class="head">Result</span>
      <span class="body">{{ run.summary }}</span>
      <span v-if="ownTests" class="body small">
        <span class="muted">source · own tests: </span><span class="mono">{{ ownTests }}</span>
      </span>
      <div v-for="p in partialFlows" :key="p.target" class="small dim">
        <span class="lbl muted" style="font-size: 12px">{{ p.target }}</span>
        · {{ p.ids.length }} failing {{ p.ids.length === 1 ? 'flow' : 'flows' }} did not block the
        target (a step the compiler could not express):
        <code v-for="b in p.ids" :key="b" class="flow-id">{{ b }}</code>
      </div>
      <div v-for="d in acceptedDeviations" :key="d.target" class="stack small" style="gap: 2px">
        <span>
          <span class="lbl muted" style="font-size: 12px">{{ d.target }}</span>
          <span class="dim">
            · {{ d.items.length }} finding{{ d.items.length === 1 ? '' : 's' }} accepted as
            deviations</span
          >
        </span>
        <ul class="list dim deviations">
          <li v-for="(text, i) in d.items" :key="i">{{ text }}</li>
        </ul>
      </div>
    </div>
    <div v-if="readmes.length" class="row actions">
      <a
        v-for="a in readmes"
        :key="a.id"
        :href="artifactUrl(a.id)"
        target="_blank"
        rel="noopener"
        class="btn"
        >PORT.md · {{ a.meta.target }}</a
      >
    </div>
  </section>

  <div v-if="actionError" class="callout bad" role="alert" style="margin-bottom: 16px">
    <span class="lamp" />
    <div class="body">{{ actionError }}</div>
    <button class="btn tiny" type="button" style="margin-left: auto" @click="emit('dismissError')">
      Dismiss
    </button>
  </div>
</template>

<style scoped>
.body-col {
  gap: 2px;
  min-width: 240px;
  flex: 1 1 340px;
}
.reason {
  line-height: 1.4;
}
.actions {
  gap: 8px;
  flex-wrap: wrap;
}
.flow-id {
  margin-left: 6px;
}
.deviations {
  margin-left: 16px;
  padding: 0;
}
</style>
