<script setup lang="ts">
import type { Verdict } from '@mpf/core/schemas'

definePageMeta({ key: (route) => route.path })

const { isBoard } = useDashboardStyle()
const route = useRoute()
const id = String(route.params.id)
const api = useApi()
const { view, error } = useRunView(id)
const notes = reactive<Record<string, string>>({})
const actionError = ref<string>()
const acting = ref(false)
/** The stage whose reject is waiting for a second click: rejecting cancels the whole run. */
const confirmingReject = ref<string>()

const byTarget = computed(() => {
  const m = new Map<string, Verdict[]>()
  for (const v of view.value.verdicts) m.set(v.target, [...(m.get(v.target) ?? []), v])
  return [...m.entries()].map(([target, verdicts]) => ({
    target,
    verdicts: verdicts.sort((a, b) => a.round - b.round),
  }))
})
const waiting = computed(() =>
  view.value.stages.filter((s) => s.kind === 'critique' && s.status === 'waiting_human'),
)

async function answer(stageId: string, choice: string) {
  if (acting.value) return
  if (choice === 'reject' && confirmingReject.value !== stageId) {
    confirmingReject.value = stageId
    return
  }
  confirmingReject.value = undefined
  actionError.value = undefined
  acting.value = true
  try {
    await api.post(`/runs/${id}/stages/${stageId}/answer`, {
      choice,
      note: notes[stageId]?.trim() || undefined,
    })
    notes[stageId] = ''
  } catch (e) {
    actionError.value = (e as Error).message
  } finally {
    acting.value = false
  }
}
const score = (v: Verdict) =>
  `fidelity ${v.scores.fidelity} · idiomatic ${v.scores.idiomatic} · tests ${v.scores.testAdequacy} · parity docs ${v.scores.parityDocs} · build ${v.scores.buildHealth}`
</script>

<template>
  <div>
    <template v-if="!isBoard">
      <p class="muted">
        <NuxtLink :to="`/runs/${id}`">← Run</NuxtLink> ·
        <NuxtLink :to="`/runs/${id}/tests`">Tests</NuxtLink> ·
        <NuxtLink :to="`/runs/${id}/plan`">Plan</NuxtLink>
      </p>
      <h1>Critic</h1>
    </template>
    <p v-if="error" class="callout bad" role="alert">{{ error }}</p>
    <div v-if="actionError" class="callout bad" role="alert" style="margin-bottom: 14px">
      <span class="lamp" />
      <div class="body">{{ actionError }}</div>
      <button
        class="btn tiny"
        type="button"
        style="margin-left: auto"
        @click="actionError = undefined"
      >
        Dismiss
      </button>
    </div>
    <div v-for="s in waiting" :key="s.id" class="callout" style="margin-bottom: 14px">
      <b>{{ s.target }}: the critic needs your decision.</b>
      <div class="row" style="margin-top: 8px">
        <label :for="`critic-note-${s.id}`" class="sr-only">Optional note for {{ s.target }}</label>
        <input
          :id="`critic-note-${s.id}`"
          v-model="notes[s.id]"
          type="text"
          placeholder="Optional note"
          :disabled="acting"
          style="max-width: 420px"
        />
        <button
          type="button"
          class="btn primary"
          :disabled="acting"
          @click="answer(s.id, 'accept')"
        >
          Accept remaining findings as deviations
        </button>
        <template v-if="confirmingReject === s.id">
          <button
            type="button"
            class="btn danger"
            :disabled="acting"
            @click="answer(s.id, 'reject')"
          >
            Confirm reject &amp; cancel the run
          </button>
          <button
            type="button"
            class="btn"
            :disabled="acting"
            @click="confirmingReject = undefined"
          >
            Keep waiting
          </button>
        </template>
        <button v-else type="button" class="btn" :disabled="acting" @click="answer(s.id, 'reject')">
          Reject and cancel
        </button>
      </div>
    </div>
    <p v-if="!view.run && !error" role="status" class="muted">Loading quality review…</p>
    <p v-else-if="!view.verdicts.length && !error" class="muted">
      No verdicts yet. The critic reviews each target after its tests run.
    </p>
    <div v-for="t in byTarget" :key="t.target" class="panel" style="margin-bottom: 14px">
      <h2>{{ t.target }}</h2>
      <div v-for="v in t.verdicts" :key="v.round" style="margin-bottom: 14px">
        <div class="row">
          <b>Round {{ v.round }}</b>
          <span
            class="badge"
            :class="v.decision === 'pass' ? 'ok' : v.decision === 'fix' ? 'warn' : 'bad'"
            >{{ v.decision }}</span
          >
          <span class="muted">confidence {{ Math.round(v.confidence * 100) }}%</span>
          <span class="muted">{{ score(v) }}</span>
        </div>
        <p>{{ v.summary }}</p>
        <div v-if="v.findings.length" class="board-table-scroll">
          <table>
            <thead>
              <tr>
                <th>Severity</th>
                <th>Category</th>
                <th>Where</th>
                <th>Finding</th>
                <th>Suggested fix</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="f in v.findings" :key="f.id">
                <td>
                  <span
                    class="badge"
                    :class="
                      f.severity === 'blocking' ? 'bad' : f.severity === 'advisory' ? 'warn' : ''
                    "
                    >{{ f.severity }}</span
                  >
                </td>
                <td>{{ f.category }}</td>
                <td>
                  <code v-if="f.file"
                    >{{ f.file }}<span v-if="f.line">:{{ f.line }}</span></code
                  >
                  <code v-if="f.behaviorId" class="muted">{{ f.behaviorId }}</code>
                </td>
                <td>
                  {{ f.description }}
                  <div class="muted" style="font-size: 12px">{{ f.evidence }}</div>
                </td>
                <td class="muted">{{ f.suggestedFix }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="muted">No findings.</p>
      </div>
    </div>
  </div>
</template>
