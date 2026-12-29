<script setup lang="ts">
import type { PortPlan } from '@mpf/core/schemas'

definePageMeta({ key: (route) => route.path })

const { isBoard } = useDashboardStyle()
const review = useProjectReview()
const route = useRoute()
const id = String(route.params.id)
const api = useApi()
const { view, error } = useRunView(id)

const plan = ref<PortPlan>()
const planLoading = ref(false)
const planError = ref<string>()
const loadedArtifactId = ref<string>()
const actionError = ref<string>()
const acting = ref(false)
const confirmingReject = ref(false)
const note = ref('')
const activeTarget = ref('')

const run = computed(() => view.value.run)
const planStage = computed(() => view.value.stages.find((s) => s.id === 'plan'))
const planArtifact = computed(() =>
  [...view.value.artifacts].reverse().find((x) => x.kind === 'portplan'),
)
const waiting = computed(() => planStage.value?.status === 'waiting_human')

watch(
  planArtifact,
  async (artifact) => {
    if (!artifact || loadedArtifactId.value === artifact.id) return
    planLoading.value = true
    planError.value = undefined
    try {
      const res = await fetch(`${api.base}/runs/${id}/artifacts/${artifact.id}/content`)
      if (!res.ok) throw new Error(`Could not load build plan (${res.status})`)
      const loaded = (await res.json()) as PortPlan
      // A revised plan may have arrived while this one was loading; the newer request wins.
      if (planArtifact.value?.id !== artifact.id) return
      plan.value = loaded
      loadedArtifactId.value = artifact.id
    } catch (e) {
      if (planArtifact.value?.id === artifact.id) planError.value = (e as Error).message
    } finally {
      if (planArtifact.value?.id === artifact.id) planLoading.value = false
    }
  },
  { immediate: true },
)

watch(
  () => plan.value?.targets,
  (targets) => {
    if (!targets?.length) return
    if (!targets.some((t) => t.target === activeTarget.value)) {
      activeTarget.value = targets[0]!.target
    }
  },
  { immediate: true },
)

const selectedPlan = computed(
  () => plan.value?.targets.find((t) => t.target === activeTarget.value) ?? plan.value?.targets[0],
)

const statusNote = computed(() => {
  const st = planStage.value?.status
  const runSt = run.value?.status
  if (st === 'waiting_human')
    return 'Waiting for your go-ahead. Review the screens and differences below, then approve to start building.'
  if (st === 'running') return 'Drafting the build plan from your app specification…'
  if (st === 'pending' || st === 'queued')
    return 'The build plan will appear here once source analysis finishes.'
  if (st === 'succeeded') {
    if (runSt === 'running') return 'Plan approved — the factory is currently building your ports.'
    if (runSt === 'paused') return 'Plan approved — the run is paused.'
    if (runSt === 'succeeded') return 'Plan completed and all ports finished.'
    return 'Plan approved.'
  }
  return ''
})

function platformLabel(target: string): string {
  if (isBoard.value) return boardPlatform[target] ?? target
  return target === 'ios' ? 'iOS' : target === 'android' ? 'Android' : 'Web'
}

function screenTitle(idStr: string): string {
  return idStr.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

async function answer(choice: string) {
  if (acting.value) return
  if (choice === 'reject' && !confirmingReject.value) {
    confirmingReject.value = true
    return
  }
  confirmingReject.value = false
  actionError.value = undefined
  acting.value = true
  try {
    await api.post(`/runs/${id}/stages/plan/answer`, {
      choice,
      note: note.value.trim() || undefined,
    })
    note.value = ''
  } catch (e) {
    actionError.value = (e as Error).message
  } finally {
    acting.value = false
  }
}
</script>

<template>
  <div class="plan-page">
    <div v-if="!isBoard" class="page-head">
      <div>
        <div class="crumbs">
          <NuxtLink :to="`/runs/${id}`" class="row" style="gap: 6px; color: var(--ink-2)"
            ><UiIcon name="arrow-left" :size="12" />Run
            <span class="mono" style="color: var(--ink)">{{ shortId(id) }}</span></NuxtLink
          >
          <span class="sep">·</span>
          <NuxtLink :to="`/runs/${id}/spec`" class="inline">Spec &amp; behaviors</NuxtLink>
        </div>
        <div class="row" style="gap: 14px">
          <h1 class="title">Port plan</h1>
          <StatusAnnunciator v-if="planStage" :status="planStage.status" />
        </div>
      </div>
      <div class="grow" />
      <div v-if="plan" class="readouts">
        <div class="readout">
          <span class="k">Estimate</span
          ><span class="v"
            >~{{ money(plan.estimate.costUsd, 0) }} · {{ plan.estimate.minutes }} min</span
          >
        </div>
        <div v-if="run" class="readout">
          <span class="k">Spent</span
          ><span class="v">{{ money(run.costUsd) }} / {{ money(run.options.budgetUsd, 0) }}</span>
        </div>
      </div>
    </div>

    <div v-if="error || planError" class="callout bad" role="alert" style="margin-bottom: 16px">
      <span class="lamp" />
      <div class="body">{{ error || planError }}</div>
    </div>
    <p v-else-if="!view.run || planLoading" role="status" class="muted">Loading build plan…</p>
    <div v-else-if="!plan" class="board-card">
      <p class="dim">{{ statusNote || 'No plan yet. It appears once the plan stage finishes.' }}</p>
      <NuxtLink :to="`/runs/${id}`" class="inline small">Back to build progress</NuxtLink>
    </div>

    <template v-else>
      <div class="plan-summary-bar">
        <div class="plan-status-copy">
          <StatusLamp
            v-if="planStage"
            :status="planStage.status"
            :label="
              isBoard
                ? planStage.status === 'waiting_human'
                  ? 'Needs approval'
                  : planStage.status === 'succeeded'
                    ? 'Approved'
                    : statusLabel(planStage.status)
                : statusLabel(planStage.status)
            "
          />
          <p class="dim">{{ statusNote }}</p>
        </div>
        <div class="plan-metrics">
          <div class="plan-metric">
            <span class="plan-metric-k">Estimated</span>
            <strong
              >~{{ money(plan.estimate.costUsd, 0) }} · {{ plan.estimate.minutes }} min</strong
            >
          </div>
          <div v-if="run" class="plan-metric">
            <span class="plan-metric-k">Spent</span>
            <strong>{{ money(run.costUsd) }} of {{ money(run.options.budgetUsd, 0) }}</strong>
          </div>
          <div class="plan-metric">
            <span class="plan-metric-k">Shared logic</span>
            <strong>{{
              plan.core.enabled ? `On (${plan.core.functions.length} fn)` : 'Off'
            }}</strong>
          </div>
        </div>
      </div>

      <div class="board-toolbar plan-actions-bar">
        <div class="row">
          <button type="button" class="btn" @click="review.discuss('plan')">
            Discuss this plan
          </button>
          <button type="button" class="btn" @click="review.showDesign()">
            Explore 3 design directions
          </button>
        </div>
        <div class="row">
          <NuxtLink :to="`/runs/${id}/spec`" class="inline small">App specification</NuxtLink>
          <NuxtLink :to="`/runs/${id}`" class="inline small">Build progress</NuxtLink>
        </div>
      </div>

      <section
        v-if="waiting"
        class="callout tall"
        role="region"
        aria-label="Approve build plan"
        style="margin-bottom: 18px"
      >
        <span class="lamp live" />
        <div class="stack" style="gap: 2px; flex: 1 1 280px">
          <span class="head">Approve to start building</span>
          <span class="body dim"
            >Optional note goes to every platform builder. Rejecting cancels this run.</span
          >
        </div>
        <div class="row" style="gap: 8px; flex-wrap: wrap">
          <label for="plan-note" class="sr-only">Optional instruction for the builders</label>
          <input
            id="plan-note"
            v-model="note"
            type="text"
            placeholder="Optional note for the builders"
            :disabled="acting"
            style="width: min(320px, 100%)"
          />
          <button class="btn primary" type="button" :disabled="acting" @click="answer('approve')">
            <UiIcon name="check" />Approve plan
          </button>
          <template v-if="confirmingReject">
            <button class="btn danger" type="button" :disabled="acting" @click="answer('reject')">
              Confirm reject &amp; cancel
            </button>
            <button class="btn" type="button" :disabled="acting" @click="confirmingReject = false">
              Keep waiting
            </button>
          </template>
          <button v-else class="btn" type="button" :disabled="acting" @click="answer('reject')">
            Reject &amp; cancel
          </button>
        </div>
      </section>

      <div v-if="actionError" class="callout bad" role="alert" style="margin-bottom: 18px">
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

      <section
        v-if="plan.questionsForHuman.length"
        class="callout"
        role="region"
        aria-label="Questions for you"
        style="margin-bottom: 18px"
      >
        <span class="lamp" />
        <div class="stack" style="gap: 6px; flex: 1">
          <span class="head">Questions before building</span>
          <ul class="plan-questions">
            <li v-for="q in plan.questionsForHuman" :key="q">{{ q }}</li>
          </ul>
        </div>
      </section>

      <div v-if="plan.targets.length > 1" class="board-toolbar" style="margin-bottom: 14px">
        <div class="seg-group" role="group" aria-label="Choose platform plan">
          <button
            v-for="t in plan.targets"
            :key="t.target"
            type="button"
            class="seg"
            :class="{ on: selectedPlan?.target === t.target }"
            :aria-pressed="selectedPlan?.target === t.target"
            @click="activeTarget = t.target"
          >
            {{ platformLabel(t.target) }}
            <span class="muted small">· {{ t.screenMap.length }} screens</span>
          </button>
        </div>
        <span v-if="selectedPlan" class="hint small">
          {{ selectedPlan.uiFramework }}
        </span>
      </div>

      <section v-if="selectedPlan" class="plan-card" :class="isBoard ? 'board-card' : 'pane boxed'">
        <div class="board-toolbar">
          <div class="row" style="gap: 10px">
            <h2 class="plan-section-title">{{ platformLabel(selectedPlan.target) }}</h2>
            <span class="tag">{{ selectedPlan.uiFramework }}</span>
          </div>
          <div class="row small muted" style="gap: 12px">
            <span>{{ selectedPlan.screenMap.length }} screens</span>
            <span v-if="selectedPlan.persistenceMap.length"
              >{{ selectedPlan.persistenceMap.length }} saved
              {{ selectedPlan.persistenceMap.length === 1 ? 'key' : 'keys' }}</span
            >
            <span v-if="selectedPlan.deviations.length"
              >{{ selectedPlan.deviations.length }}
              {{ selectedPlan.deviations.length === 1 ? 'difference' : 'differences' }}</span
            >
          </div>
        </div>

        <div class="stack" style="gap: 10px">
          <h3 class="plan-subhead">Screens &amp; plan notes</h3>
          <ol class="plan-screens">
            <li v-for="m in selectedPlan.screenMap" :key="m.screen" class="plan-screen-row">
              <div class="plan-screen-meta">
                <strong class="plan-screen-name">{{ screenTitle(m.screen) }}</strong>
                <code class="plan-screen-id">{{ m.screen }}</code>
                <code class="plan-screen-file">{{ m.file }}</code>
              </div>
              <p class="plan-screen-notes">
                {{ m.notes || 'Matches the original screen layout and behavior.' }}
              </p>
            </li>
          </ol>
        </div>

        <div v-if="selectedPlan.deviations.length" class="stack" style="gap: 10px">
          <h3 class="plan-subhead">Notable differences from the original</h3>
          <ul class="plan-diff-list">
            <li v-for="d in selectedPlan.deviations" :key="d.what" class="plan-diff-item">
              <div class="row" style="gap: 8px">
                <strong>{{ d.what }}</strong>
                <span v-if="d.accepted" class="tag good">accepted</span>
              </div>
              <p class="dim">{{ d.why }}</p>
            </li>
          </ul>
        </div>

        <details class="board-details plan-details">
          <summary>
            Technical architecture, data storage &amp; integrations
            <span class="muted small">
              · {{ selectedPlan.persistenceMap.length }} storage ·
              {{ selectedPlan.integrationMap.length }} integrations
            </span>
          </summary>
          <div class="plan-tech-body">
            <div class="plan-tech-block">
              <h4>Project layout</h4>
              <p class="dim">{{ selectedPlan.layout }}</p>
            </div>
            <div class="plan-tech-block">
              <h4>State management</h4>
              <p class="dim">{{ selectedPlan.stateStrategy }}</p>
            </div>
            <div class="plan-tech-grid">
              <div class="plan-tech-block">
                <h4>Saved data</h4>
                <p v-if="!selectedPlan.persistenceMap.length" class="hint">Nothing persisted.</p>
                <div
                  v-for="p in selectedPlan.persistenceMap"
                  :key="p.sourceKey"
                  class="plan-tech-item"
                >
                  <span
                    ><code>{{ p.sourceKey }}</code> → {{ p.mechanism }}</span
                  >
                  <StatusLamp
                    :status="p.sameWireFormat ? 'ok' : 'warn'"
                    :label="p.sameWireFormat ? 'same format' : 'format changes'"
                  />
                </div>
              </div>
              <div class="plan-tech-block">
                <h4>Integrations</h4>
                <p v-if="!selectedPlan.integrationMap.length" class="hint">None.</p>
                <div v-for="i in selectedPlan.integrationMap" :key="i.kind" class="plan-tech-item">
                  <span class="row" style="gap: 8px"
                    ><strong>{{ i.kind }}</strong>
                    <StatusLamp :status="i.decision === 'port' ? 'ok' : 'warn'" :label="i.decision"
                  /></span>
                  <span class="dim small">{{ i.rationale }}</span>
                </div>
              </div>
            </div>
          </div>
        </details>
      </section>

      <div class="plan-bottom-grid">
        <section class="plan-card" :class="isBoard ? 'board-card' : 'pane boxed'">
          <div class="board-toolbar">
            <h2 class="plan-section-title">Shared logic</h2>
            <StatusLamp
              :status="plan.core.enabled ? 'ok' : 'skipped'"
              :label="plan.core.enabled ? `${plan.core.functions.length} functions` : 'Off'"
            />
          </div>
          <p class="plan-prose dim">{{ plan.core.rationale }}</p>
          <details v-if="plan.core.functions.length" class="board-details">
            <summary>Show {{ plan.core.functions.length }} shared functions</summary>
            <ul class="plan-fn-list">
              <li v-for="f in plan.core.functions" :key="f.name">
                <code>{{ f.name }}</code>
                <span class="dim">{{ f.description }}</span>
              </li>
            </ul>
          </details>
        </section>

        <section class="plan-card" :class="isBoard ? 'board-card' : 'pane boxed'">
          <div class="board-toolbar">
            <h2 class="plan-section-title">Automated checks</h2>
            <span class="hint small">
              {{ plan.testPlan.e2e.length }} flows · {{ plan.testPlan.unit.length }} unit
            </span>
          </div>
          <p class="plan-prose dim">
            Each port will be checked with
            <strong>{{ plan.testPlan.e2e.length }} user flows</strong>,
            <strong>{{ plan.testPlan.unit.length }} unit test suites</strong>, and
            <strong>{{ plan.testPlan.parity.length }} parity checks</strong>.
          </p>
          <details
            v-if="
              plan.testPlan.unit.length || plan.testPlan.e2e.length || plan.testPlan.parity.length
            "
            class="board-details"
          >
            <summary>Show planned test IDs</summary>
            <div class="kv plan-test-ids">
              <span class="k">Unit</span>
              <span>{{ plan.testPlan.unit.join(', ') || 'none' }}</span>
              <span class="k">User flows</span>
              <span class="mono small">{{ plan.testPlan.e2e.join(', ') || 'none' }}</span>
              <span class="k">Parity</span>
              <span>{{ plan.testPlan.parity.join(', ') || 'none' }}</span>
            </div>
          </details>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.plan-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.plan-summary-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
  padding: 16px 20px;
  border: 1px solid var(--rule);
  border-radius: 12px;
  background: var(--panel);
}
.plan-status-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 620px;
}
.plan-status-copy p {
  font-size: 14px;
  line-height: 1.5;
}
.plan-metrics {
  display: flex;
  gap: 24px;
  flex-wrap: wrap;
}
.plan-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13.5px;
}
.plan-metric-k {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-3);
}
.plan-actions-bar {
  margin-bottom: 0;
}
.plan-questions {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 14px;
  line-height: 1.5;
}
.plan-card {
  gap: 20px;
}
.plan-section-title {
  font-size: 18px;
  font-weight: 600;
  margin: 0;
}
.plan-subhead {
  font-size: 13px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-3);
  margin: 0;
}
.plan-screens {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.plan-screen-row {
  display: grid;
  grid-template-columns: minmax(180px, 280px) minmax(0, 1fr);
  gap: 12px 28px;
  padding: 14px 0;
  border-top: 1px solid var(--rule-soft, var(--rule));
  align-items: start;
}
.plan-screen-row:first-child {
  border-top-color: var(--rule);
}
.plan-screen-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.plan-screen-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
}
.plan-screen-id {
  font-size: 11.5px;
  color: var(--ink-3);
}
.plan-screen-file {
  font-size: 11.5px;
  color: var(--ink-3);
  overflow-wrap: anywhere;
  margin-top: 2px;
}
.plan-screen-notes {
  font-size: 14px;
  line-height: 1.6;
  color: var(--ink);
  max-width: 72ch;
  overflow-wrap: anywhere;
  margin: 0;
}
.plan-diff-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.plan-diff-item {
  padding: 12px 14px;
  border: 1px solid var(--rule);
  border-radius: 8px;
  background: var(--ground);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13.5px;
  line-height: 1.5;
}
.plan-details {
  border-top: 1px solid var(--rule);
  padding-top: 14px;
}
.plan-tech-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 14px;
}
.plan-tech-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.plan-tech-block h4 {
  margin: 0;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-3);
}
.plan-tech-block p {
  font-size: 13.5px;
  line-height: 1.6;
  max-width: 78ch;
}
.plan-tech-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
}
.plan-tech-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  padding: 8px 0;
  border-bottom: 1px solid var(--rule-faint, var(--rule));
}
.plan-tech-item:last-child {
  border-bottom: 0;
}
.plan-bottom-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.plan-prose {
  font-size: 13.5px;
  line-height: 1.6;
  max-width: 68ch;
}
.plan-fn-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.plan-fn-list li {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.plan-test-ids {
  grid-template-columns: 96px minmax(0, 1fr);
  margin-top: 10px;
  font-size: 13px;
}
@media (max-width: 820px) {
  .plan-screen-row,
  .plan-tech-grid,
  .plan-bottom-grid {
    grid-template-columns: 1fr;
  }
  .plan-screen-row {
    gap: 8px;
  }
}
</style>
