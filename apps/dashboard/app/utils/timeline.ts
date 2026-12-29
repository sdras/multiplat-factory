import type { Stage } from '@mpf/core/schemas'

/**
 * Layout for the run timeline, in pixels of the track it is drawn on.
 *
 * The axis is working time, not wall-clock time: stretches where no stage ran (a pause, a wait
 * for a decision, a night with the server off) are folded to a sliver, so a run that sat paused
 * for two days still shows its stages at a readable size instead of as a smear at the left edge.
 * Bars keep a minimum width and never overlap inside a lane, and nothing is placed past the track.
 */

export interface TimelineBar {
  id: string
  left: number
  width: number
  /** A stage that has not started: drawn dashed after the work so far. */
  ghost: boolean
}

export interface TimelineTick {
  left: number
  label: string
  /** False when the label would run past the right edge; the mark is still drawn. */
  labelled: boolean
}

export interface TimelineLayout {
  bars: Map<string, TimelineBar>
  ticks: TimelineTick[]
  /** Where "now" sits, for a run that is still going. */
  nowLeft: number
  /** Working time elapsed, in ms (what the axis measures). */
  workedMs: number
  /** True when idle time was folded out of the axis. */
  folded: boolean
}

export interface TimelineInput {
  createdAt: string
  updatedAt: string
  finished: boolean
  now: number
  /** Stages grouped by lane, in display order. */
  lanes: Stage[][]
  /** Width of a lane's track in px. */
  width: number
}

export const BAR_MIN = 16
const BAR_GAP = 2
const GHOST_MAX = 96
/** Room a tick label needs, so labels neither collide nor leave the track. */
const TICK_LABEL = 64
const STEPS_S = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400]

/** When a stage's bar starts and stops, or undefined for a stage that never started. */
export function stageSpan(
  stage: Stage,
  now: number,
  lastKnown: number,
  finished: boolean,
): { start: number; stop: number } | undefined {
  if (!stage.startedAt) return undefined
  const start = Date.parse(stage.startedAt)
  if (Number.isNaN(start)) return undefined
  // Only a running stage is still growing. One that was paused, requeued, or is waiting for a
  // decision has no end time of its own; it stopped no later than the run's last change.
  const stop = stage.endedAt
    ? Date.parse(stage.endedAt)
    : stage.status === 'running' && !finished
      ? now
      : lastKnown
  return { start, stop: Math.max(start, Number.isNaN(stop) ? start : stop) }
}

export function layoutTimeline(input: TimelineInput): TimelineLayout {
  const width = Math.max(120, input.width)
  const t0 = Date.parse(input.createdAt)
  const lastKnown = Math.max(t0, Date.parse(input.updatedAt) || t0)
  const now = Math.max(input.now, t0)
  const spans = new Map<string, { start: number; stop: number }>()
  for (const lane of input.lanes)
    for (const s of lane) {
      const span = stageSpan(s, now, lastKnown, input.finished)
      if (span) spans.set(s.id, span)
    }

  // Merge the stage spans into stretches of work.
  const busy: { start: number; stop: number }[] = []
  for (const span of [...spans.values()].sort((a, b) => a.start - b.start)) {
    const last = busy[busy.length - 1]
    if (last && span.start <= last.stop) last.stop = Math.max(last.stop, span.stop)
    else busy.push({ ...span })
  }
  const worked = busy.reduce((sum, b) => sum + (b.stop - b.start), 0)
  const end = input.finished ? Math.max(lastKnown, busy.at(-1)?.stop ?? t0) : now
  // An idle stretch is drawn no longer than this.
  const fold = Math.max(3_000, worked * 0.03)
  const points: { t: number; x: number }[] = [{ t: t0, x: 0 }]
  let folded = false
  let cursor = t0
  let x = 0
  const idle = (until: number) => {
    const gap = Math.max(0, until - cursor)
    if (gap > fold) folded = true
    x += Math.min(gap, fold)
  }
  for (const b of busy) {
    idle(b.start)
    points.push({ t: Math.max(b.start, cursor), x })
    x += Math.max(0, b.stop - Math.max(b.start, cursor))
    cursor = Math.max(cursor, b.stop)
    points.push({ t: cursor, x })
  }
  idle(end)
  points.push({ t: Math.max(end, cursor), x })
  const axisLength = Math.max(x, 1_000)

  /** Wall-clock time to axis time. */
  const axis = (t: number): number => {
    if (t <= points[0]!.t) return 0
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      if (t <= b.t) return b.t === a.t ? b.x : a.x + ((t - a.t) / (b.t - a.t)) * (b.x - a.x)
    }
    return points[points.length - 1]!.x
  }

  // Stages still to come get room on the right while the run is going.
  const mostPending = Math.max(
    0,
    ...input.lanes.map((l) => l.filter((s) => !spans.has(s.id)).length),
  )
  const reserve = input.finished
    ? 0
    : Math.min(width * 0.45, mostPending * (BAR_MIN * 2.5 + BAR_GAP) + (mostPending ? 8 : 0))
  const scale = (width - reserve - 6) / axisLength
  const nowLeft = Math.min(width, axis(now) * scale)

  const bars = new Map<string, TimelineBar>()
  for (const lane of input.lanes) {
    const started = lane
      .filter((s) => spans.has(s.id))
      .map((s) => ({ s, span: spans.get(s.id)! }))
      .sort((a, b) => a.span.start - b.span.start || a.s.ord - b.s.ord)
    const pending = lane.filter((s) => !spans.has(s.id))
    const placed: TimelineBar[] = []
    let right = 0
    for (const { s, span } of started) {
      const left = Math.max(axis(span.start) * scale, right ? right + BAR_GAP : 0)
      const w = Math.max(BAR_MIN, axis(span.stop) * scale - axis(span.start) * scale)
      placed.push({ id: s.id, left, width: w, ghost: false })
      right = left + w
    }
    if (pending.length) {
      const from = Math.max(right ? right + BAR_GAP : 0, input.finished ? 0 : nowLeft + BAR_GAP + 2)
      const each = Math.min(GHOST_MAX, Math.max(BAR_MIN, (width - from) / pending.length - BAR_GAP))
      pending.forEach((s, i) => {
        placed.push({ id: s.id, left: from + i * (each + BAR_GAP), width: each, ghost: true })
      })
      right = from + pending.length * (each + BAR_GAP) - BAR_GAP
    }
    // Minimum widths can push a crowded lane past the track: squeeze the lane back into it.
    const squeeze = right > width ? width / right : 1
    for (const b of placed) {
      const left = b.left * squeeze
      bars.set(b.id, {
        ...b,
        left,
        width: Math.max(4, Math.min(b.width * squeeze, width - left)),
      })
    }
  }

  // Ticks: as many as fit, on round numbers of working time.
  const ticks: TimelineTick[] = []
  const maxTicks = Math.max(2, Math.floor((width - reserve) / TICK_LABEL))
  const visible = axisLength / 1000
  const stepS =
    STEPS_S.find((s) => visible / s <= maxTicks) ?? Math.ceil(visible / maxTicks / 86_400) * 86_400
  for (let t = 0; t * 1000 <= axisLength + 1; t += stepS) {
    const left = t * 1000 * scale
    if (left > width) break
    ticks.push({ left, label: tickLabel(t), labelled: left <= width - TICK_LABEL + 8 })
  }

  return { bars, ticks, nowLeft, workedMs: axisLength, folded }
}

function tickLabel(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}
