import type { MaybeRefOrGetter } from 'vue'
import { applyEvent, emptyView, type RunView } from '@mpf/core/reducer'
import type { Artifact, Event, Run, Stage } from '@mpf/core/schemas'

/**
 * Loads a run snapshot, then keeps it live over SSE. The view is derived purely
 * from the event log with the same reducer the server tests use.
 */
export function useRunView(runId: MaybeRefOrGetter<string>) {
  const api = useApi()
  const view = ref<RunView>(emptyView())
  const connected = ref(false)
  const workerActive = ref(false)
  const error = ref<string | undefined>()
  let source: EventSource | undefined
  let mounted = false
  let generation = 0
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
  }

  async function refreshStatus(id: string, token: number) {
    try {
      const snap = await api.get<{
        run: Run
        stages: Stage[]
        artifacts: Artifact[]
        active?: boolean
      }>(`/runs/${id}`)
      if (token !== generation) return
      workerActive.value = Boolean(snap.active)
      if (!view.value.run || snap.run.updatedAt > view.value.run.updatedAt) {
        view.value = {
          ...view.value,
          run: snap.run,
          stages: snap.stages,
          artifacts: snap.artifacts,
        }
      }
    } catch {
      // Transient wake-from-sleep failure; EventSource reconnect will retry.
    }
  }

  async function load() {
    const id = toValue(runId)
    const token = ++generation
    disconnect()
    error.value = undefined
    workerActive.value = false
    view.value = emptyView()
    if (!id) return
    try {
      const snap = await api.get<{
        run: Run
        stages: Stage[]
        artifacts: Artifact[]
        active?: boolean
      }>(`/runs/${id}`)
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
      return
    }
    if (token === generation) connect(id, token)
  }

  function connect(id: string, token: number) {
    disconnect()
    source = new EventSource(`${api.base}/runs/${id}/events?after=-1`)
    source.onopen = () => {
      if (token === generation) {
        connected.value = true
        void refreshStatus(id, token)
      }
    }
    source.onerror = () => {
      if (token === generation) connected.value = false
    }
    source.addEventListener('ping', ((msg: MessageEvent) => {
      if (token !== generation) return
      try {
        const data = JSON.parse(msg.data) as { active?: boolean }
        if (typeof data?.active === 'boolean') workerActive.value = data.active
      } catch {
        // Legacy numeric timestamp ping.
      }
    }) as EventListener)
    const handle = (msg: MessageEvent) => {
      if (token !== generation) return
      const e = JSON.parse(msg.data) as Event
      view.value = applyEvent(view.value, e)
      if (e.type === 'run.status') {
        if (e.run.status === 'running') void refreshStatus(id, token)
        else if (e.run.status !== 'queued') workerActive.value = false
      }
    }
    for (const t of [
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
    ])
      source.addEventListener(t, handle as EventListener)
  }

  function onWake() {
    if (!mounted || (typeof document !== 'undefined' && document.visibilityState === 'hidden'))
      return
    const id = toValue(runId)
    if (!id) return
    if (!connected.value || !source || source.readyState === EventSource.CLOSED) {
      void load()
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

  return { view, connected, workerActive, lastEventAt, error, reload: load }
}
