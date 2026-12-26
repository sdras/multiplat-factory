import { consola } from 'consola'
import { join } from 'pathe'
import {
  STAGE_CATALOG,
  applyEvent,
  emptyView,
  loadConfig,
  type Event,
  type MpfConfig,
  type Run,
  type RunView,
} from '@mpf/core'
import { daemonAlive, readDaemonInfo, startDaemon, type Daemon } from '@mpf/server'
import { cliVersion } from '../version.ts'

export const log = consola.withTag('mpf')

export async function config(): Promise<MpfConfig> {
  return loadConfig()
}

/** Use the running daemon if there is one, otherwise start an embedded one for this process. */
export async function ensureDaemon(cfg: MpfConfig): Promise<{ url: string; embedded?: Daemon }> {
  const info = readDaemonInfo(cfg.dataDir)
  if (await daemonAlive(info)) return { url: info!.url }
  const embedded = await startDaemon({
    config: { ...cfg, server: { ...cfg.server, port: 0 } },
    version: cliVersion(),
    writeInfo: false,
  })
  return { url: embedded.url, embedded }
}

interface ApiIssue {
  path?: (string | number)[]
  message?: string
}

export async function api<T>(url: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${url}/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = (await res.json().catch(() => ({}))) as T & {
    error?: string
    issues?: ApiIssue[]
  }
  if (!res.ok) {
    const details = body.issues?.length
      ? `: ${body.issues
          .map((i) => `${i.path?.length ? `${i.path.join('.')}: ` : ''}${i.message ?? 'invalid'}`)
          .join('; ')}`
      : ''
    throw new Error(`${body.error ?? `${res.status} ${res.statusText}`}${details}`)
  }
  return body
}

export function describeRun(run: Run): string {
  return `${run.id}  ${run.status.padEnd(13)} ${run.source.locator} -> ${run.targets.join(',')}  $${run.costUsd.toFixed(2)}`
}

export interface FollowOptions {
  embedded?: Daemon
  /** Only stream events with seq > after (default -1, i.e. from the start). */
  after?: number
}

export interface FollowResult {
  view: RunView
  interrupted: boolean
}

/**
 * Stream events until the run settles or the user sends SIGINT/SIGTERM.
 * Handles clean shutdown for embedded daemons (pausing active stages) and clean detach for `mpf serve`.
 */
export async function followRun(
  url: string,
  runId: string,
  opts: FollowOptions = {},
): Promise<FollowResult> {
  const after = opts.after ?? -1
  const controller = new AbortController()
  let interrupted = false
  const onSignal = () => {
    if (interrupted) return
    interrupted = true
    if (opts.embedded) {
      log.warn('interrupted; pausing run and shutting down embedded daemon…')
      const current = opts.embedded.store.getRun(runId)
      if (current && ['running', 'queued'].includes(current.status)) {
        try {
          opts.embedded.orchestrator.pause(runId, 'interrupted by signal')
        } catch {
          /* ignore */
        }
      }
    } else {
      log.info(`detached; the run continues in the daemon at ${url}/runs/${runId}`)
    }
    controller.abort()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let view = emptyView()
  const seenStage = new Map<string, string>()
  const progress = { lastDollar: 0 }
  const settled = new Set([
    'succeeded',
    'partial',
    'failed',
    'cancelled',
    'waiting_human',
    'paused',
  ])

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const res = await fetch(`${url}/api/v1/runs/${runId}/events?after=${after}`, {
      signal: controller.signal,
    })
    if (!res.ok || !res.body) throw new Error(`cannot stream events: ${res.status}`)
    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    outer: for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const data = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n')
        if (!data || frame.includes('event: ping')) continue
        const event = JSON.parse(data) as Event
        view = applyEvent(view, event)
        reportEvent(event, seenStage, progress, view.run?.options.budgetUsd)
        if (event.type === 'run.status' && settled.has(event.run.status) && event.seq > 0) {
          if (event.run.status === 'waiting_human') {
            const stageId = view.pending?.stageId ?? '<stageId>'
            const choices = view.pending?.choices.map((c) => c.id).join('|') || 'approve|reject'
            const answerCmd = `mpf answer ${runId} ${stageId} <${choices}>`
            log.warn(
              opts.embedded
                ? `run is waiting for you: run \`${answerCmd}\`, or start \`mpf serve\` to answer in the dashboard`
                : `run is waiting for you: open ${url}/runs/${runId} or run \`${answerCmd}\``,
            )
          }
          break outer
        }
      }
    }
  } catch (err) {
    if (!interrupted) throw err
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await reader?.cancel().catch(() => {})
  }
  if (!interrupted && after >= 0) {
    try {
      const snap = await api<{
        run: Run
        stages: RunView['stages']
        artifacts: RunView['artifacts']
      }>(url, `/runs/${runId}`)
      view = { ...view, run: snap.run, stages: snap.stages, artifacts: snap.artifacts }
    } catch {
      /* keep streamed view */
    }
  }
  return { view, interrupted }
}

function reportEvent(
  e: Event,
  seen: Map<string, string>,
  progress: { lastDollar: number },
  budgetUsd?: number,
) {
  switch (e.type) {
    case 'stage.status': {
      const prev = seen.get(e.stage.id)
      if (prev === e.stage.status) return
      seen.set(e.stage.id, e.stage.status)
      if (e.stage.status === 'pending' || e.stage.status === 'queued') return
      const title =
        STAGE_CATALOG[e.stage.kind].title + (e.stage.target ? ` [${e.stage.target}]` : '')
      const extra = e.stage.skipReason
        ? ` (${e.stage.skipReason})`
        : e.stage.error
          ? ` (${e.stage.error.message})`
          : ''
      log.info(`${e.stage.status.padEnd(13)} ${title}${extra}`)
      return
    }
    case 'build.result': {
      const target = e.stageId?.split(':')[1]
      const label = target ? ` [${target}]` : ''
      log.info(
        `build${label} ${e.ok ? 'ok' : `failed (${e.errors} error${e.errors === 1 ? '' : 's'})`}${e.warnings ? `, ${e.warnings} warning${e.warnings === 1 ? '' : 's'}` : ''}`,
      )
      return
    }
    case 'test.result': {
      const r = e.result
      const flaky = r.summary.flaky ? `, ${r.summary.flaky} flaky` : ''
      log.info(
        `test  [${r.target}] ${r.kind}: ${r.status} ${r.summary.passed}/${r.summary.total}${flaky}`,
      )
      return
    }
    case 'critic.verdict': {
      const v = e.verdict
      log.info(
        `critic [${v.target}] round ${v.round}: ${v.decision} (fidelity ${v.scores.fidelity}/5, ${v.findings.length} finding${v.findings.length === 1 ? '' : 's'})`,
      )
      return
    }
    case 'log':
      if (e.level === 'warn' || e.level === 'error') log[e.level](e.message)
      return
    case 'human.required':
      log.warn(`needs a decision: ${e.reason}`)
      return
    case 'cost.update': {
      const bucket = Math.floor(e.runCostUsd)
      if (bucket > progress.lastDollar) {
        progress.lastDollar = bucket
        const cap = budgetUsd ? ` / $${budgetUsd}` : ''
        log.info(`spend         $${e.runCostUsd.toFixed(2)}${cap}`)
      }
      return
    }
    default:
      return
  }
}

export function printSummary(view: RunView) {
  const run = view.run
  if (!run) return
  const counts = view.stages.reduce<Record<string, number>>((acc, s) => {
    acc[s.status] = (acc[s.status] ?? 0) + 1
    return acc
  }, {})
  console.log('')
  log.info(
    `run ${run.id}: ${run.status}  cost $${run.costUsd.toFixed(2)} / $${run.options.budgetUsd}`,
  )
  log.info(
    `stages: ${Object.entries(counts)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}`,
  )
  if (run.summary) log.info(`result: ${run.summary}`)
  log.info(`run dir: ${run.runDir}`)
  const readmes = new Map(
    view.artifacts
      .filter((a) => a.kind === 'port-readme')
      .map((a) => [String(a.meta.target ?? 'port'), a]),
  )
  for (const [target, a] of readmes) {
    log.info(`PORT.md [${target}]: ${join(run.runDir, a.relPath)}`)
  }
}
