<script setup lang="ts">
import { STAGE_CATALOG } from '@mpf/core/stages'
import type { RunView } from '@mpf/core/reducer'
import type { TestResult } from '@mpf/core/schemas'

const props = defineProps<{
  id: string
  view: RunView
  acting: boolean
  actionError?: string
}>()
const emit = defineEmits<{
  answer: [payload: { choice: string; note?: string }]
  dismissError: []
}>()

const note = ref('')
const confirmingReject = ref(false)
const api = useApi()

const run = computed(() => props.view.run!)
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
