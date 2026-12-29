<script setup lang="ts">
import { STAGE_CATALOG } from '@mpf/core/stages'
import type { Run, Stage } from '@mpf/core/schemas'

/**
 * The run as lanes on a time axis: Analyze, Core, one lane per target, Finish.
 * The axis is working time: idle stretches (a pause, a wait for a decision) are folded, bars keep
 * a readable minimum width without overlapping, and stages still to come sit dashed after "now".
 * Positions are computed in pixels of the measured track (`layoutTimeline`), so nothing can be
 * placed outside it.
 */
const props = defineProps<{ run: Run; stages: Stage[]; now: number; selected?: string }>()
const emit = defineEmits<{ select: [id: string] }>()

const finished = computed(() => TERMINAL_RUN.has(props.run.status))
/** Only a run with a stage in flight moves with the clock; otherwise the layout is still. */
const ticking = computed(() => !finished.value && props.stages.some((s) => s.status === 'running'))

const track = ref<HTMLElement>()
const width = ref(800)
let observer: ResizeObserver | undefined
onMounted(() => {
  if (!track.value) return
  width.value = track.value.clientWidth || width.value
  observer = new ResizeObserver((entries) => {
    const w = entries[0]?.contentRect.width
    if (w) width.value = w
  })
  observer.observe(track.value)
})
onUnmounted(() => observer?.disconnect())

const ORDER = computed(() => ['analyze', 'core', ...props.run.targets, 'finish'])
const groups = computed(() => {
  const map = new Map<string, Stage[]>()
  for (const s of props.stages) {
    const key = laneOf(s)
    map.set(key, [...(map.get(key) ?? []), s])
  }
  return ORDER.value.filter((key) => map.has(key)).map((key) => ({ key, stages: map.get(key)! }))
})

const layout = computed(() =>
  layoutTimeline({
    createdAt: props.run.createdAt,
    updatedAt: props.run.updatedAt,
    finished: finished.value,
    // A run with nothing in flight does not need a new layout every second.
    now: ticking.value ? props.now : Math.max(Date.parse(props.run.updatedAt), 0) || props.now,
    lanes: groups.value.map((g) => g.stages),
    width: width.value,
  }),
)

interface Bar {
  id: string
  status: string
  title: string
  left: number
  width: number
  tight: boolean
  aria: string
}
const lanes = computed(() =>
  groups.value.map(({ key, stages }) => {
    const bars = stages.flatMap<Bar>((s) => {
      const box = layout.value.bars.get(s.id)
      if (!box) return []
      const title = STAGE_CATALOG[s.kind].title
      const span = s.startedAt ? `, ${stageWindow(s, props.now)}` : ''
      return {
        id: s.id,
        status: s.status,
        title,
        left: box.left,
        width: box.width,
        tight: box.width < 44,
        aria: `${title}${s.target ? ` for ${s.target}` : ''}, ${statusLabel(s.status)}${span}`,
      }
    })
    const note = `${stages.filter((s) => s.status === 'succeeded').length}/${stages.length} · ${statusLabel(groupStatus(stages))}`
    return { key, title: LANE_TITLES[key] ?? key, note, bars }
  }),
)
/** The label is centered on the cursor but kept inside the track. */
const nowLabelLeft = computed(() =>
  Math.min(Math.max(layout.value.nowLeft, 22), Math.max(22, width.value - 22)),
)
</script>

<template>
  <div class="timeline" role="group" aria-label="Stage timeline">
    <div v-for="lane in lanes" :key="lane.key" class="lane">
      <div class="lane-label">
        <span class="lbl">{{ lane.title }}</span>
        <span class="note">{{ lane.note }}</span>
      </div>
      <div class="track">
        <button
          v-for="b in lane.bars"
          :key="b.id"
          type="button"
          class="bar"
          :class="[`st-${b.status}`, { selected: b.id === selected, tight: b.tight }]"
          :style="{ left: `${b.left}px`, width: `${b.width}px` }"
          :title="b.aria"
          :aria-label="b.aria"
          :aria-pressed="b.id === selected"
          @click="emit('select', b.id)"
        >
          <span class="lamp" :class="{ live: isLive(b.status) }" />
          <span class="name">{{ b.title }}</span>
        </button>
      </div>
    </div>
    <div class="axis">
      <div class="axis-note">{{ layout.folded ? 'working time' : '' }}</div>
      <div ref="track" class="track">
        <span v-for="t in layout.ticks" :key="t.left" class="tick" :style="{ left: `${t.left}px` }"
          ><i /><span v-if="t.labelled">{{ t.label }}</span></span
        >
        <template v-if="!finished">
          <div class="cursor" :style="{ left: `${layout.nowLeft}px` }" />
          <div class="cursor-label" :style="{ left: `${nowLabelLeft}px` }">NOW</div>
        </template>
      </div>
    </div>
  </div>
</template>
