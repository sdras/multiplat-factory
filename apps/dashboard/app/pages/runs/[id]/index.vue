<script setup lang="ts">
import { STAGE_CATALOG } from '@mpf/core/stages'
import type { Stage } from '@mpf/core/schemas'

definePageMeta({ key: (route) => route.path })

const { isBoard } = useDashboardStyle()
const route = useRoute()
const id = String(route.params.id)
const api = useApi()
const { view, connected, hydrating, workerActive, lastEventAt, error, reload, refresh } =
  useRunView(id)
const { now } = useClock(1000)
const selected = ref<string>()
const instruction = ref('')
const actionError = ref<string>()
const acting = ref(false)
const confirmingCancel = ref(false)
const technicalOpen = ref(!isBoard.value)
const technicalEl = ref<HTMLDetailsElement>()
watch(isBoard, (board) => {
  if (!board) technicalOpen.value = true
})
async function openTechnical() {
  technicalOpen.value = true
  await nextTick()
  technicalEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const run = computed(() => view.value.run)
const finished = computed(() => !!run.value && TERMINAL_RUN.has(run.value.status))
const elapsed = computed(() => (run.value ? clock(runElapsed(run.value, now.value)) : '0:00'))
const budgetBlocked = computed(() =>
  view.value.stages.some(
    (s) =>
      s.error?.class === 'budget-exhausted' &&
      (s.status === 'paused' || s.status === 'blocked' || s.status === 'failed'),
  ),
)
const shouldResumeOnTopUp = computed(() => run.value?.status === 'paused' || budgetBlocked.value)
const budgetHeadroom = computed(() => {
  if (!run.value) return 0
  const base = Math.max(run.value.options.budgetUsd, run.value.costUsd)
  return Math.max(0, Math.floor((500 - base) * 100) / 100)
})
const quickAdds = computed(() => [15, 30, 50].filter((d) => d <= budgetHeadroom.value))
const addBudgetAmount = ref(20)
watch(budgetHeadroom, (h) => {
  if (h > 0 && addBudgetAmount.value > h) addBudgetAmount.value = Math.max(1, Math.floor(h))
})
const canTopUp = computed(
  () =>
    !!run.value &&
    (!finished.value || budgetBlocked.value) &&
    !acting.value &&
    Number.isFinite(addBudgetAmount.value) &&
    addBudgetAmount.value > 0 &&
    addBudgetAmount.value <= budgetHeadroom.value,
)

/** The stage under inspection: what you clicked, else what needs you, else what is running, else the latest one. */
const current = computed<Stage | undefined>(
  () =>
    view.value.stages.find((s) => s.id === selected.value) ??
    view.value.stages.find((s) => s.status === 'waiting_human') ??
    view.value.stages.find((s) => s.status === 'running') ??
    [...view.value.stages].reverse().find((s) => s.startedAt),
)
const info = computed(() => (current.value ? STAGE_CATALOG[current.value.kind] : undefined))
const transcript = computed(() =>
  current.value ? (view.value.transcripts[current.value.id] ?? []) : [],
)
const runLog = computed(() => view.value.transcripts['_run'] ?? [])

const breakdown = computed(() => {
  const sums = new Map<string, number>()
  for (const s of view.value.stages) {
    const key = laneOf(s)
    const label =
      key === 'analyze' ? 'analysis' : key === 'finish' ? 'report' : (LANE_TITLES[key] ?? key)
    sums.set(label, (sums.get(label) ?? 0) + s.costUsd)
  }
  return [...sums].filter(([, v]) => v > 0).map(([label, value]) => ({ label, value }))
})

const isOrphaned = computed(
  () =>
    !!run.value &&
    (run.value.status === 'running' || run.value.status === 'queued') &&
    !workerActive.value,
)
const canPause = computed(() => run.value?.status === 'running' && workerActive.value)
/** Spent up to the cap: only more budget moves the run on, so a bare Resume is not offered. */
const atBudgetCap = computed(() => !!run.value && run.value.costUsd >= run.value.options.budgetUsd)
const canResume = computed(
  () => (run.value?.status === 'paused' || isOrphaned.value) && !atBudgetCap.value,
)
const deckActivity = computed(() => {
  if (!connected.value) return { status: 'warn', label: 'reconnecting' }
  if (hydrating.value) return { status: 'pending', label: 'loading history' }
  if (isOrphaned.value) return { status: 'warn', label: 'worker stopped' }
  if (run.value?.status === 'running' && workerActive.value) {
    return { status: 'running', label: `active · ${relativeAge(lastEventAt.value, now.value)}` }
  }
  return { status: 'ok', label: 'stream live' }
})
const canCancel = computed(() =>
  ['running', 'paused', 'waiting_human', 'queued'].includes(run.value?.status ?? ''),
)
const rerunnable = computed(
  () =>
    !!current.value && ['succeeded', 'blocked', 'skipped', 'failed'].includes(current.value.status),
)
const steerable = computed(
  () => !!current.value && ['running', 'queued', 'pending'].includes(current.value.status),
)

watch(canCancel, (ok) => {
  if (!ok) confirmingCancel.value = false
})

async function act(path: string, body?: unknown): Promise<boolean> {
  if (acting.value) return false
  actionError.value = undefined
  acting.value = true
  try {
    // Control actions answer at once; a longer wait means the server is not there.
    const res = await api.post<{ active?: boolean }>(`/runs/${id}${path}`, body, 15_000)
    // The answer says whether a worker is on the run now; without it, ask.
    if (typeof res?.active === 'boolean') workerActive.value = res.active
    else void refresh()
    return true
  } catch (e) {
    actionError.value = (e as Error).message
    // A refused action often means the page was behind (the run moved on elsewhere).
    void refresh()
    return false
  } finally {
    acting.value = false
  }
}
async function answer(payload: { choice: string; note?: string }) {
  if (!view.value.pending?.stageId) return
  await act(`/stages/${view.value.pending.stageId}/answer`, payload)
}
async function sendInstruction() {
  if (!current.value || !instruction.value.trim()) return
  const ok = await act(`/stages/${current.value.id}/instruct`, { text: instruction.value.trim() })
  if (ok) instruction.value = ''
}
async function topup(payload: { budgetUsd?: number; addUsd?: number; resume: boolean }) {
  await act('/budget', payload)
}
async function cancelRun() {
  if (!confirmingCancel.value) {
    confirmingCancel.value = true
    return
  }
  confirmingCancel.value = false
  await act('/cancel')
}
const artifactUrl = (aid: string) => `${api.base}/runs/${id}/artifacts/${aid}/content`
</script>

<template>
  <div>
    <div v-if="error" class="callout bad" role="alert" style="margin-bottom: 16px">
      <span class="lamp" />
      <div>
        <div class="head">Cannot load this run</div>
        <div class="body">{{ error }}</div>
      </div>
      <button class="btn tiny" type="button" style="margin-left: auto" @click="reload()">
        Retry
      </button>
    </div>

    <template v-if="run">
      <BoardRunOverview
        v-if="isBoard"
        :view="view"
        :connected="connected"
        :worker-active="workerActive"
        :hydrating="hydrating"
        :last-event-at="lastEventAt"
        :elapsed="elapsed"
        :acting="acting"
        @action="act($event)"
        @open-technical="openTechnical"
        @topup="topup"
      >
        <template #banners>
          <RunBanners
            :id="id"
            :view="view"
            :acting="acting"
            :worker-active="workerActive"
            :action-error="actionError"
            @answer="answer"
            @topup="topup"
            @resume="act('/resume')"
            @dismiss-error="actionError = undefined"
          />
        </template>
      </BoardRunOverview>
      <section v-if="!isBoard" class="run-head">
        <div class="row" style="gap: 12px; align-items: baseline">
          <span class="lbl muted" style="font-size: 13px">Run</span>
          <h1
            class="mono"
            style="font-size: 24px; font-weight: 700; letter-spacing: 0.02em; margin: 0"
          >
            {{ shortId(run.id) }}
          </h1>
        </div>
        <StatusAnnunciator :status="run.status" />
        <span v-if="run.options.fake" class="tag dashed">fake</span>
        <div class="source">
          <span class="row" style="gap: 8px">
            <span class="mono">{{ run.source.locator }}</span>
            <span v-if="run.source.commit" class="mono muted small"
              >@ {{ run.source.commit.slice(0, 7) }}</span
            >
          </span>
          <span class="row small dim" style="gap: 8px">
            <span>{{
              [run.source.platform, run.source.framework].filter(Boolean).join(' · ') || 'source'
            }}</span>
            <UiIcon name="arrow-right" :size="14" />
            <span style="color: var(--ink)">{{ run.targets.join(', ') }}</span>
            <span class="muted">· shared core: {{ run.options.coreMode }}</span>
            <span v-if="!run.options.fake" class="muted mono"
              >· {{ run.options.llm?.provider ?? 'auto' }} / {{ run.options.models.generate }}</span
            >
          </span>
        </div>
        <div class="grow" />
        <div class="row" style="gap: 20px">
          <NuxtLink :to="`/runs/${id}/spec`" class="inline small">Spec &amp; behaviors</NuxtLink>
          <NuxtLink :to="`/runs/${id}/plan`" class="inline small">Plan</NuxtLink>
          <NuxtLink :to="`/runs/${id}/tests`" class="inline small">Tests &amp; screens</NuxtLink>
          <NuxtLink :to="`/runs/${id}/critic`" class="inline small">Critic</NuxtLink>
          <NuxtLink :to="`/runs/${id}/core`" class="inline small">Core</NuxtLink>
          <NuxtLink :to="`/runs/${id}/release`" class="inline small">Release</NuxtLink>
        </div>
        <div class="row" style="gap: 8px; align-items: baseline">
          <span class="lbl muted" style="font-size: 12px">{{ finished ? 'Took' : 'Elapsed' }}</span>
          <span class="mono tnum" style="font-size: 22px; font-weight: 700">{{ elapsed }}</span>
        </div>
        <StatusLamp :status="deckActivity.status" :label="deckActivity.label" />
        <div class="row" style="gap: 8px">
          <button class="btn" type="button" :disabled="!canPause || acting" @click="act('/pause')">
            <UiIcon name="pause" />Pause
          </button>
          <button
            class="btn"
            type="button"
            :disabled="!canResume || acting"
            @click="act('/resume')"
          >
            <UiIcon name="play" />Resume
          </button>
          <template v-if="confirmingCancel">
            <button class="btn danger" type="button" :disabled="acting" @click="cancelRun">
              Confirm cancel
            </button>
            <button class="btn" type="button" :disabled="acting" @click="confirmingCancel = false">
              Keep
            </button>
          </template>
          <button
            v-else
            class="btn"
            type="button"
            :disabled="!canCancel || acting"
            @click="cancelRun"
          >
            <UiIcon name="x" />Cancel
          </button>
        </div>
      </section>

      <RunBanners
        v-if="!isBoard"
        :id="id"
        :view="view"
        :acting="acting"
        :worker-active="workerActive"
        :action-error="actionError"
        @answer="answer"
        @topup="topup"
        @resume="act('/resume')"
        @dismiss-error="actionError = undefined"
      />

      <details
        id="run-technical"
        ref="technicalEl"
        class="run-technical"
        :open="technicalOpen"
        @toggle="technicalOpen = ($event.target as HTMLDetailsElement).open"
      >
        <summary v-if="isBoard">Technical details, live logs &amp; controls</summary>
        <div v-if="isBoard" class="board-toolbar">
          <div class="row">
            <NuxtLink
              v-for="[path, label] in [
                ['spec', 'App specification'],
                ['plan', 'Build plan'],
                ['critic', 'Quality review'],
                ['core', 'Shared logic'],
              ]"
              :key="path"
              :to="`/runs/${id}/${path}`"
              class="btn"
              >{{ label }}</NuxtLink
            >
          </div>
          <div class="row">
            <template v-if="confirmingCancel">
              <button class="btn danger" type="button" :disabled="acting" @click="cancelRun">
                Confirm cancel run
              </button>
              <button
                class="btn"
                type="button"
                :disabled="acting"
                @click="confirmingCancel = false"
              >
                Keep running
              </button>
            </template>
            <button
              v-else
              class="btn"
              type="button"
              :disabled="!canCancel || acting"
              @click="cancelRun"
            >
              Cancel run
            </button>
          </div>
        </div>
        <section style="margin-bottom: 16px">
          <PanelTitle
            title="Timeline"
            :meta="
              finished
                ? 'click a stage to inspect it'
                : 'seconds since start · click a stage to inspect it'
            "
          />
          <RunTimeline
            :run="run"
            :stages="view.stages"
            :now="now"
            :selected="current?.id"
            @select="selected = $event"
          />
        </section>

        <section class="grid-hair three main-grid">
          <div class="left">
            <div class="pane stage-pane">
              <div class="panel-title">
                <span class="l strong">{{ info ? info.title : 'Transcript' }}</span>
                <span v-if="current?.target" class="tag">{{ current.target }}</span>
                <StatusLamp v-if="current" :status="current.status" />
                <span class="r" />
                <span v-if="current" class="meta">{{ stageWindow(current, now) }}</span>
              </div>
              <div v-if="current?.error" class="callout bad" style="padding: 8px 12px; gap: 8px">
                <span class="mono small" style="color: var(--bad)">{{ current.error.class }}</span>
                <span class="body">{{ current.error.message }}</span>
              </div>
              <p v-if="current?.skipReason" class="hint">Skipped: {{ current.skipReason }}</p>
              <TranscriptList
                :items="transcript"
                :empty="hydrating ? 'Loading this run’s history…' : 'Nothing yet for this stage.'"
              />
              <div v-if="steerable" class="row" style="gap: 8px; flex-wrap: nowrap">
                <label for="instruct" class="sr-only">Send an instruction to this worker</label>
                <input
                  id="instruct"
                  v-model="instruction"
                  type="text"
                  placeholder="Send an instruction to this worker"
                  @keyup.enter="sendInstruction"
                />
                <button
                  class="btn"
                  type="button"
                  :disabled="acting || !instruction.trim()"
                  @click="sendInstruction"
                >
                  <UiIcon name="send" />Send
                </button>
              </div>
            </div>
            <div class="pane log-pane">
              <PanelTitle title="Run log" />
              <TranscriptList
                :items="runLog"
                compact
                :empty="hydrating ? 'Loading this run’s history…' : 'No run-level messages yet.'"
              />
            </div>
          </div>

          <aside class="right">
            <div class="pane">
              <PanelTitle
                title="Now"
                :meta="
                  current
                    ? `attempt ${current.attempt}/${current.maxAttempts} · ${money(current.costUsd)}`
                    : undefined
                "
              />
              <template v-if="info && current">
                <p style="font-size: 13px">{{ info.description }}</p>
                <p class="small dim">
                  <span class="muted">Can go wrong · </span>{{ info.whatCanGoWrong }}
                </p>
                <p class="small dim">
                  <span class="muted">You can · </span>{{ info.whatYouCanDo }}
                </p>
                <div>
                  <button
                    class="btn"
                    type="button"
                    :disabled="!rerunnable || acting"
                    @click="act(`/stages/${current.id}/rerun`)"
                  >
                    <UiIcon name="refresh" />Re-run this stage
                  </button>
                </div>
              </template>
              <p v-else class="hint">Select a stage on the timeline to see what it does.</p>
            </div>

            <div class="pane">
              <BudgetTape :cost="run.costUsd" :cap="run.options.budgetUsd" :breakdown="breakdown" />
              <div
                v-if="(!finished || budgetBlocked) && budgetHeadroom > 0"
                class="stack"
                style="gap: 8px; margin-top: 8px"
              >
                <div v-if="quickAdds.length" class="row" style="gap: 6px">
                  <button
                    v-for="delta in quickAdds"
                    :key="delta"
                    type="button"
                    class="btn tiny"
                    :class="{ primary: shouldResumeOnTopUp && delta === 30 }"
                    :disabled="acting"
                    @click="topup({ addUsd: delta, resume: shouldResumeOnTopUp })"
                  >
                    +${{ delta }}
                  </button>
                </div>
                <form
                  class="row"
                  style="gap: 6px; flex-wrap: nowrap"
                  @submit.prevent="topup({ addUsd: addBudgetAmount, resume: shouldResumeOnTopUp })"
                >
                  <label :for="`deck-topup-${run.id}`" class="sr-only">Add budget (USD)</label>
                  <span class="mono small muted">+$</span>
                  <input
                    :id="`deck-topup-${run.id}`"
                    v-model.number="addBudgetAmount"
                    type="number"
                    min="1"
                    :max="budgetHeadroom"
                    step="1"
                    :disabled="acting"
                    style="width: 78px"
                  />
                  <button
                    type="submit"
                    class="btn"
                    :class="{ primary: shouldResumeOnTopUp }"
                    :disabled="!canTopUp"
                  >
                    {{ shouldResumeOnTopUp ? 'Add & resume' : 'Add budget' }}
                  </button>
                </form>
              </div>
            </div>

            <div class="pane">
              <PanelTitle title="Tests" />
              <table v-if="view.tests.length">
                <tbody>
                  <tr v-for="t in view.tests" :key="t.stageId + t.kind">
                    <td class="lbl dim" style="font-size: 12px">{{ t.target }}</td>
                    <td class="muted">{{ t.kind }}</td>
                    <td><StatusLamp :status="t.status" /></td>
                    <td class="num">{{ t.summary.passed }}/{{ t.summary.total }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-else class="hint">{{ hydrating ? 'Loading…' : 'No results yet.' }}</p>
            </div>

            <div class="pane">
              <PanelTitle title="Critic" />
              <div v-for="v in view.verdicts" :key="v.stageId + v.round" class="stack verdict">
                <div class="row small" style="gap: 8px">
                  <span class="lbl dim" style="font-size: 12px">{{ v.target }}</span>
                  <span class="muted">round {{ v.round }}</span>
                  <StatusLamp :status="v.decision" />
                  <span class="grow" />
                  <span class="mono muted small"
                    >fidelity {{ v.scores.fidelity }}/5 · tests {{ v.scores.testAdequacy }}/5 ·
                    {{ v.findings.length }} findings</span
                  >
                </div>
                <div class="small dim">{{ v.summary }}</div>
              </div>
              <p v-if="!view.verdicts.length" class="hint">
                {{ hydrating ? 'Loading…' : 'No verdicts yet.' }}
              </p>
            </div>

            <div class="pane">
              <PanelTitle
                title="Artifacts"
                :meta="view.artifacts.length ? `${view.artifacts.length} files` : undefined"
              />
              <ul v-if="view.artifacts.length" class="artifacts">
                <li v-for="a in view.artifacts" :key="a.id">
                  <code v-if="a.mime === 'inode/directory'" class="mono">{{ a.relPath }}</code>
                  <a v-else :href="artifactUrl(a.id)" target="_blank" rel="noopener" class="mono">{{
                    a.relPath
                  }}</a>
                  <span class="muted small">{{ a.kind }}</span>
                </li>
              </ul>
              <p v-else class="hint">None yet.</p>
            </div>
          </aside>
        </section>
      </details>
    </template>
    <p v-else-if="!error" class="muted">Loading…</p>
  </div>
</template>

<style scoped>
.run-head {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-wrap: wrap;
  padding-bottom: 16px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--rule);
}
.run-head .source {
  display: flex;
  flex-direction: column;
  gap: 1px;
  line-height: 1.35;
  min-width: 0;
}
/* Decision and result callouts: a long reason wraps in its column; the controls stay together at the end. */
.callout.tall {
  align-items: flex-start;
}
.callout.tall > .lamp {
  margin-top: 6px;
}
.callout .body-col {
  flex: 1 1 360px;
  min-width: 0;
  gap: 4px;
  line-height: 1.4;
}
.callout .reason {
  max-width: 90ch;
  overflow-wrap: anywhere;
}
.callout .actions {
  margin-left: auto;
  gap: 8px;
  flex-wrap: nowrap;
}
.deviations {
  padding-left: 16px;
  max-width: 90ch;
  line-height: 1.45;
}
.deviations li + li {
  margin-top: 2px;
}
.flow-id {
  margin-right: 6px;
  color: var(--ink);
}
.main-grid {
  min-height: 620px;
}
.left {
  display: flex;
  flex-direction: column;
}
.stage-pane {
  flex-grow: 1;
  min-height: 0;
}
.stage-pane .transcript {
  max-height: 460px;
  min-height: 240px;
}
.log-pane {
  border-top: 1px solid var(--rule);
}
.log-pane .transcript {
  max-height: 150px;
}
.right {
  display: flex;
  flex-direction: column;
}
.right .pane + .pane {
  border-top: 1px solid var(--rule);
}
.verdict {
  padding: 4px 0;
  border-bottom: 1px solid var(--rule-faint);
  gap: 2px;
}
.artifacts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.artifacts li {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  min-height: 22px;
}
@media (max-width: 900px) {
  .main-grid {
    min-height: 0;
  }
  .run-head {
    gap: 12px;
  }
}
</style>
