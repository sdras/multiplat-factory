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
  const error = ref<string | undefined>()
  let source: EventSource | undefined
  let mounted = false
  let generation = 0
  /** The project the board's nav names while a run page is open. */
  const project = useBoardProject()
  watch(
    () => view.value.run,
    (run) => {
      if (run)
        project.value = { id: run.id, name: projectName(run.source.locator), status: run.status }
    },
  )

  function disconnect() {
    source?.close()
    source = undefined
    connected.value = false
  }

  async function load() {
    const id = toValue(runId)
    const token = ++generation
    disconnect()
    error.value = undefined
    view.value = emptyView()
    if (!id) return
    try {
      const snap = await api.get<{ run: Run; stages: Stage[]; artifacts: Artifact[] }>(
        `/runs/${id}`,
      )
      if (token !== generation) return
      view.value = { ...emptyView(), run: snap.run, stages: snap.stages, artifacts: snap.artifacts }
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
      if (token === generation) connected.value = true
    }
    source.onerror = () => {
      if (token === generation) connected.value = false
    }
    const handle = (msg: MessageEvent) => {
      if (token !== generation) return
      const e = JSON.parse(msg.data) as Event
      view.value = applyEvent(view.value, e)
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

  watch(
    () => toValue(runId),
    () => {
      if (mounted) void load()
    },
  )

  onMounted(() => {
    mounted = true
    void load()
  })
  onUnmounted(() => {
    mounted = false
    generation++
    disconnect()
  })

  return { view, connected, error, reload: load }
}
