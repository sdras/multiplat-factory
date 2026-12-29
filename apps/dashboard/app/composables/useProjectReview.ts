import type { ReviewContext, ReviewEntry, Run } from '@mpf/core/schemas'
export interface ProjectReviewState {
  entries: ReviewEntry[]
  run: Run
  chatCapUsd: number
  busy: boolean
  versions: { id: string; createdAt: string; status: string; targets: string[] }[]
  pending?: { stageId?: string; reason: string; choices: { id: string; label: string }[] }
}
export function useProjectReview() {
  const open = useState('review-open', () => false)
  const designOpen = useState('review-design-open', () => false)
  const designId = useState('review-design-id', () => '')
  const runId = useState('review-run-id', () => '')
  const state = useState<ProjectReviewState | undefined>('review-state')
  const error = useState('review-error', () => '')
  const contexts = useState<Record<string, ReviewContext>>('review-contexts', () => ({}))
  const drafts = useState<Record<string, string>>('review-drafts', () => ({}))
  const pending = useState<Record<string, boolean>>('review-pending', () => ({}))
  /** The run whose action produced `error`; empty when it came from a refresh (or there is none). */
  const errorOwner = useState('review-error-owner', () => '')
  /** A failed send's request id per run, so sending the same text again cannot save it twice. */
  const retries = useState<Record<string, { text: string; requestId: string }>>(
    'review-retries',
    () => ({}),
  )
  const context = computed({
    get: () => contexts.value[runId.value] ?? { page: 'project' as const, feedbackIds: [] },
    set: (value: ReviewContext) => {
      contexts.value[runId.value] = value
    },
  })
  const draft = computed({
    get: () => drafts.value[runId.value] ?? '',
    set: (value: string) => {
      drafts.value[runId.value] = value
    },
  })
  const sending = computed(() => pending.value[runId.value] ?? false)
  const api = useApi()
  async function refresh() {
    const id = runId.value
    if (!id) return
    try {
      const next = await api.get<ProjectReviewState>(`/runs/${id}/review/context`)
      if (!next?.run || !Array.isArray(next.entries))
        throw new Error(
          'Chat and feedback need the updated server. Restart it after the active ports finish.',
        )
      if (id === runId.value) {
        state.value = next
        // The layout polls this every few seconds: an action's error must outlive the poll.
        if (errorOwner.value !== id) fail('')
      }
    } catch (e) {
      if (id === runId.value && (!error.value || errorOwner.value !== id))
        fail((e as Error).message)
    }
  }
  /** Show an error; one owned by a run stays until that run's next action instead of the next poll. */
  function fail(message: string, owner = '') {
    error.value = message
    errorOwner.value = message ? owner : ''
  }
  function discuss(page: ReviewContext['page'], text = '', feedbackIds: string[] = []) {
    context.value = { page, feedbackIds }
    if (text) draft.value = text
    open.value = true
  }
  function showDesign(id = '') {
    designId.value = id
    designOpen.value = true
  }
  async function generateDesign(
    text: string,
    target: 'web' | 'ios' | 'android',
    requestId: string,
    impeccable: boolean,
  ) {
    const id = runId.value
    if (pending.value[id]) return
    pending.value[id] = true
    fail('')
    try {
      const result = await api.post<ProjectReviewState>(`/runs/${id}/review/designs`, {
        requestId,
        impeccable,
        text,
        context: { ...context.value, target },
      })
      if (runId.value === id) {
        state.value = result
        designId.value =
          result.entries.findLast((e) => e.kind === 'design' && e.requestId === requestId)?.id ?? ''
      }
    } catch (e) {
      if (id === runId.value) fail((e as Error).message, id)
      throw e
    } finally {
      pending.value[id] = false
    }
  }
  async function action<T>(path: string, body: unknown = {}) {
    fail('')
    try {
      const result = await api.post<T>(`/runs/${runId.value}/review/${path}`, body)
      await refresh()
      return result
    } catch (e) {
      fail((e as Error).message, runId.value)
      throw e
    }
  }
  async function send() {
    if (!draft.value.trim() || sending.value) return
    const id = runId.value
    const text = draft.value
    const attached = { ...context.value, feedbackIds: [...context.value.feedbackIds] }
    const prior = retries.value[id]
    const requestId = prior?.text === text ? prior.requestId : crypto.randomUUID()
    pending.value[id] = true
    drafts.value[id] = ''
    fail('')
    try {
      await api.post(`/runs/${id}/review/chat`, { requestId, text, context: attached })
      retries.value = Object.fromEntries(Object.entries(retries.value).filter(([k]) => k !== id))
      contexts.value[id] = { ...attached, feedbackIds: [] }
      if (runId.value === id) await refresh()
    } catch (e) {
      // The server may have saved the message before the reply failed; the same id makes a
      // second send continue that request instead of adding the message again.
      retries.value[id] = { text, requestId }
      if (!drafts.value[id]) drafts.value[id] = text
      if (runId.value === id) fail((e as Error).message, id)
    } finally {
      pending.value[id] = false
    }
  }
  return {
    designOpen,
    designId,
    showDesign,
    generateDesign,
    open,
    runId,
    state,
    error,
    fail,
    context,
    draft,
    sending,
    refresh,
    discuss,
    action,
    send,
  }
}
