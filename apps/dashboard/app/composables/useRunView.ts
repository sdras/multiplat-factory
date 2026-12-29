import type { MaybeRefOrGetter } from 'vue'
import { applyEvent, emptyView, type RunView } from '@mpf/core/reducer'
import type { Artifact, Event, Run, Stage } from '@mpf/core/schemas'

interface Snapshot {
  run: Run
  stages: Stage[]
  artifacts: Artifact[]
  active?: boolean
}

const EVENT_TYPES = [
  'run.status',
  'stage.status',
  'agent.message',
  'agent.tool_use',
  'agent.tool_result',
  'proc.started',
  'proc.stdout',
  'proc.stderr',
  'proc.exited',
  'build.result',
  'test.result',
  'critic.verdict',
  'cost.update',
  'artifact.added',
  'control',
  'human.required',
  'log',
]

/** How long live events are gathered before the view is updated once for all of them. */
const FLUSH_MS = 50
/** The snapshot is one small read; if it takes longer than this the server is not there. */
const SNAPSHOT_TIMEOUT_MS = 8_000
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 15_000]

/**
 * Loads a run snapshot, then keeps it live over SSE. The view is derived purely
 * from the event log with the same reducer the server tests use.
 *
 * The snapshot is what the page shows first: it is the run as it is now. The stream then replays
 * the run's whole history, which is folded off screen and swapped in when the server says the
 * replay is over (`hydrating` is true until then), so the page never plays back the run's past
 * statuses or offers actions that belonged to them.
 */
export function useRunView(runId: MaybeRefOrGetter<string>) {
  const api = useApi()
  // The reducer never mutates, so the view only needs to announce that it was replaced.
  const view = shallowRef<RunView>(emptyView())
  const connected = ref(false)
  const hydrating = ref(true)
  const workerActive = ref(false)
  const error = ref<string | undefined>()
  let source: EventSource | undefined
  let mounted = false
  let generation = 0
  /** The view being rebuilt from the replay; undefined once the stream is live. */
  let staging: RunView | undefined
  let queue: Event[] = []
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  /** The project the board's nav names while a run page is open. */
  const project = useBoardProject()
  const lastEventAt = computed(() => view.value.lastEventAt ?? view.value.run?.updatedAt)
  watch(
    () => view.value.run,
    (run) => {
      if (run) {
        project.value = { id: run.id, name: projectName(run.source.locator), status: run.status }
        if (run.status !== 'running' && run.status !== 'queued') workerActive.value = false
      }
    },
  )

  function disconnect() {
    source?.close()
    source = undefined
    connected.value = false
    clearTimeout(retryTimer)
    retryTimer = undefined
    clearTimeout(flushTimer)
    flushTimer = undefined
    queue = []
    staging = undefined
  }

  /** Ask the server whether a worker is driving the run right now (and adopt the run if we have none). */
  async function refreshStatus(id: string, token: number) {
    try {
      const snap = await api.get<Snapshot>(`/runs/${id}`, SNAPSHOT_TIMEOUT_MS)
      if (token !== generation) return
      workerActive.value = Boolean(snap.active)
      if (!view.value.run) {
        view.value = {
          ...view.value,
          run: snap.run,
          stages: snap.stages,
          artifacts: snap.artifacts,
        }
      }
    } catch {
      // Transient wake-from-sleep failure; the stream's reconnect will retry.
    }
  }

  async function load() {
    const id = toValue(runId)
    const token = ++generation
    disconnect()
    error.value = undefined
    workerActive.value = false
    hydrating.value = true
    view.value = emptyView()
    if (!id) return
    try {
      const snap = await api.get<Snapshot>(`/runs/${id}`, SNAPSHOT_TIMEOUT_MS)
      if (token !== generation) return
      workerActive.value = Boolean(snap.active)
      view.value = {
        ...emptyView(),
        run: snap.run,
        stages: snap.stages,
        artifacts: snap.artifacts,
      }
    } catch (e) {
      if (token !== generation) return
      error.value = (e as Error).message
      hydrating.value = false
      // An unreachable server (as opposed to "no such run") is worth waiting for: keep trying,
      // with the message on screen, so the page fills in by itself when the server is back.
      if (e instanceof TypeError) scheduleReconnect(id, token)
      return
    }
    retries = 0
    connect(id, token, -1)
  }

  function flush() {
    flushTimer = undefined
    if (!queue.length) return
    let next = view.value
    let nowRunning = false
    for (const e of queue) {
      next = applyEvent(next, e)
      if (e.type === 'run.status') nowRunning = e.run.status === 'running'
    }
    queue = []
    view.value = next
    // A run that just went (back) to running: learn at once whether a worker picked it up.
    if (nowRunning) void refreshStatus(toValue(runId), generation)
  }

  /** The replay is over: show what it built and go live. */
  function settle(state?: { active?: boolean }) {
    if (staging) {
      // An empty replay (nothing new since `after`) leaves the view as it is.
      if (staging.lastSeq > view.value.lastSeq || !view.value.run) {
        view.value = staging.run ? staging : { ...staging, ...snapshotOf(view.value) }
      }
      staging = undefined
    }
    hydrating.value = false
    if (typeof state?.active === 'boolean') workerActive.value = state.active
  }

  /**
   * Open the stream after `after`. From -1 the history is rebuilt from nothing (off screen);
   * from a later point the missed events are folded onto the view we already have.
   */
  function connect(id: string, token: number, after: number) {
    disconnect()
    staging = after < 0 ? emptyView() : view.value
    const es = new EventSource(`${api.base}/runs/${id}/events?after=${after}`)
    source = es
    es.onopen = () => {
      if (token !== generation) return
      connected.value = true
      retries = 0
    }
    es.onerror = () => {
      if (token !== generation) return
      connected.value = false
      // The browser retries a dropped stream by itself; a refused one (the server answered with
      // an error, or was not there at all) is closed for good, so that retry is ours.
      if (es.readyState === EventSource.CLOSED) scheduleReconnect(id, token)
    }
    const state = (msg: MessageEvent): { active?: boolean } | undefined => {
      try {
        const data: unknown = JSON.parse(msg.data)
        return data && typeof data === 'object' ? (data as { active?: boolean }) : undefined
      } catch {
        return undefined
      }
    }
    es.addEventListener('ready', ((msg: MessageEvent) => {
      if (token === generation) settle(state(msg))
    }) as EventListener)
    es.addEventListener('ping', ((msg: MessageEvent) => {
      if (token !== generation) return
      // A server without `ready` sends its first ping when the replay is over.
      if (staging) settle(state(msg))
      else {
        const s = state(msg)
        if (typeof s?.active === 'boolean') workerActive.value = s.active
      }
    }) as EventListener)
    const handle = (msg: MessageEvent) => {
      if (token !== generation) return
      const e = JSON.parse(msg.data) as Event
      if (staging) {
        staging = applyEvent(staging, e)
        return
      }
      queue.push(e)
      flushTimer ??= setTimeout(flush, FLUSH_MS)
    }
    for (const t of EVENT_TYPES) es.addEventListener(t, handle as EventListener)
  }

  function scheduleReconnect(id: string, token: number) {
    if (retryTimer || !mounted) return
    const wait = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)]!
    retries += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (token === generation) void reconnect()
    }, wait)
  }

  /** Reopen the stream where the view left off, keeping what is on screen. */
  async function reconnect() {
    const id = toValue(runId)
    if (!id) return
    if (!view.value.run) return load()
    const token = generation
    try {
      const snap = await api.get<Snapshot>(`/runs/${id}`, SNAPSHOT_TIMEOUT_MS)
      if (token !== generation) return
      workerActive.value = Boolean(snap.active)
      error.value = undefined
    } catch (e) {
      if (token !== generation) return
      connected.value = false
      // fetch rejects with a TypeError when the server cannot be reached: keep the view and try
      // again. Anything else is the server's answer (the run is gone), which retrying won't change.
      if (e instanceof TypeError) scheduleReconnect(id, token)
      else error.value = (e as Error).message
      return
    }
    flush()
    connect(id, token, view.value.lastSeq)
  }

  function onWake() {
    if (!mounted || (typeof document !== 'undefined' && document.visibilityState === 'hidden'))
      return
    const id = toValue(runId)
    if (!id) return
    if (!connected.value || !source || source.readyState === EventSource.CLOSED) {
      clearTimeout(retryTimer)
      retryTimer = undefined
      void reconnect()
    } else {
      void refreshStatus(id, generation)
    }
  }

  watch(
    () => toValue(runId),
    () => {
      if (mounted) void load()
    },
  )

  onMounted(() => {
    mounted = true
    void load()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake)
    if (typeof window !== 'undefined') window.addEventListener('online', onWake)
  })
  onUnmounted(() => {
    mounted = false
    generation++
    disconnect()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake)
    if (typeof window !== 'undefined') window.removeEventListener('online', onWake)
  })

  return {
    view,
    connected,
    /** True until the run's history has been replayed; the snapshot is on screen meanwhile. */
    hydrating,
    workerActive,
    lastEventAt,
    error,
    reload: load,
    /** Ask the server again whether a worker is driving the run (after a control action). */
    refresh: () => refreshStatus(toValue(runId), generation),
  }
}

function snapshotOf(view: RunView): Pick<RunView, 'run' | 'stages' | 'artifacts'> {
  return { run: view.run, stages: view.stages, artifacts: view.artifacts }
}
