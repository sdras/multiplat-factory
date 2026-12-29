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

/** A failure the user can act on: printed as one line, without a stack trace. */
export class CliError extends Error {}

/** Run a command body; expected failures print their message and set a non-zero exit code. */
export async function guarded(fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    if (!(err instanceof CliError)) throw err
    log.error(err.message)
    process.exitCode = 1
  }
}

/**
 * Refuse flags a command does not define. The argument parser ignores them, so a misspelt
 * `--buget 100` or `--untill plan` would start a run on the defaults without a word.
 */
export function checkFlags(rawArgs: string[], known: Record<string, unknown>): void {
  const flags = Object.entries(known)
    .filter(([, def]) => (def as { type?: string } | null)?.type !== 'positional')
    .map(([name]) => name)
  const names = new Set([...flags, 'help', 'version'])
  for (const raw of rawArgs) {
    if (raw === '--') return
    if (!raw.startsWith('--')) continue
    const name = raw.slice(2).split('=')[0]!
    if (names.has(name) || (name.startsWith('no-') && names.has(name.slice(3)))) continue
    throw new CliError(
      `unknown option --${name}${flags.length ? `; this command takes: ${flags.map((f) => `--${f}`).join(', ')}` : '; this command takes no options'}`,
    )
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Use the running daemon if there is one, otherwise start an embedded one for this process. */
export async function ensureDaemon(cfg: MpfConfig): Promise<{ url: string; embedded?: Daemon }> {
  const info = readDaemonInfo(cfg.dataDir)
  if (await daemonAlive(info)) return { url: info!.url }
  // A daemon whose process is alive but slow to answer (busy with a build or a large event log)
  // is still the daemon: starting a second driver next to it would fight it for its runs.
  if (info && pidAlive(info.pid)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await daemonAlive(info)) return { url: info.url }
    }
  }
  const embedded = await startDaemon({
    config: { ...cfg, server: { ...cfg.server, port: 0 } },
    version: cliVersion(),
    writeInfo: false,
  })
  return { url: embedded.url, embedded }
}

/**
 * Close an embedded daemon once its orchestrator has let go of the run. A paused or cancelled
 * run still has workers unwinding and costs to record; closing the store under them loses both.
 */
export async function closeEmbedded(
  embedded: Daemon | undefined,
  runId?: string,
  maxWaitMs = 30_000,
): Promise<void> {
  if (!embedded) return
  if (runId) {
    const deadline = Date.now() + maxWaitMs
    while (embedded.orchestrator.isActive(runId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  await embedded.close()
}

interface ApiIssue {
  path?: (string | number)[]
  message?: string
}

export async function api<T>(url: string, path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${url}/api/v1${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    throw new CliError(
      `cannot reach the daemon at ${url} (${cause?.code ?? cause?.message ?? (err as Error).message}); check that \`mpf serve\` is still running`,
    )
  }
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
    const runId = /^\/runs\/([^/?]+)/.exec(path)?.[1]
    const error =
      res.status === 404 && body.error === 'not found' && runId
        ? `run ${runId} not found; \`mpf runs\` lists the runs in this store`
        : (body.error ?? `${res.status} ${res.statusText}`)
    throw new CliError(`${error}${details}`)
  }
  return body
}

/** Statuses at which nothing more happens until someone acts (or ever). */
export const SETTLED = new Set([
  'succeeded',
  'partial',
  'failed',
  'cancelled',
  'waiting_human',
  'paused',
])

export function describeRun(run: Run, note = ''): string {
  return `${run.id}  ${run.status.padEnd(13)} ${run.source.locator} -> ${run.targets.join(',')}  $${run.costUsd.toFixed(2)} / $${run.options.budgetUsd}${note}`
}

export interface FollowOptions {
  embedded?: Daemon
  /** Only stream events with seq > after (default -1, i.e. from the start). */
  after?: number
  /** Build the view without printing events. */
  quiet?: boolean
  /** Return as soon as the stored history has been read, whatever the run's status. */
  replayOnly?: boolean
}

export interface FollowResult {
  view: RunView
  interrupted: boolean
  /** Whether the daemon said it is driving the run (undefined when it did not say). */
  active?: boolean
  /** The event stream ended or broke before the run settled (the daemon stopped). */
  lost?: boolean
  /** The run is still marked running or queued but nothing is driving it. */
  stalled?: boolean
}

interface RunSnapshot {
  run: Run
  stages: RunView['stages']
  artifacts: RunView['artifacts']
  active?: boolean
}

/** How long to keep reading after a settling status, so the pause reason that follows it is seen. */
const SETTLE_DRAIN_MS = 300

/**
 * Stream events until the run settles or the user sends SIGINT/SIGTERM.
 * Handles clean shutdown for embedded daemons (pausing active stages) and clean detach for `mpf serve`.
 *
 * The stream first replays the run's stored history and then marks its end (`ready`, or the first
 * `ping`). A status inside the history is the past: a run that once paused or waited for an answer
 * and went on is not settled, so only the state at the end of the replay and live events count.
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
      log.warn(
        `interrupted; pausing the run and shutting down (continue later with \`mpf resume ${runId}\`)…`,
      )
      const current = opts.embedded.store.getRun(runId)
      if (current && ['running', 'queued'].includes(current.status)) {
        try {
          opts.embedded.orchestrator.pause(runId, 'interrupted by signal')
        } catch {
          /* ignore */
        }
      }
    } else {
      log.info(
        `detached; the run continues in the daemon (\`mpf follow ${runId}\` or ${url}/runs/${runId})`,
      )
    }
    controller.abort()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let view = emptyView()
  const seenStage = new Map<string, string>()
  const progress = { lastDollar: 0 }
  let replayed = false
  let active: boolean | undefined
  let idlePings = 0
  let lost = false
  let stalled = false
  let drainUntil: number | undefined

  const snapshot = async () => {
    const snap = await api<RunSnapshot>(url, `/runs/${runId}`)
    view = { ...view, run: snap.run, stages: snap.stages, artifacts: snap.artifacts }
    if (snap.active !== undefined) active = snap.active
  }
  /** True when the run is marked as working while two looks in a row found nobody driving it. */
  const nobodyDriving = () => {
    const status = view.run?.status
    if (active !== false || (status !== 'running' && status !== 'queued')) {
      idlePings = 0
      return false
    }
    idlePings += 1
    return idlePings >= 2
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const res = await fetch(`${url}/api/v1/runs/${runId}/events?after=${after}`, {
      signal: controller.signal,
    }).catch((err: unknown) => {
      if (interrupted) throw err
      throw new CliError(`cannot reach the daemon at ${url} to read run ${runId}'s events`)
    })
    if (res.status === 404) {
      throw new CliError(`run ${runId} not found; \`mpf runs\` lists the runs in this store`)
    }
    if (!res.ok || !res.body) throw new CliError(`cannot stream events: ${res.status}`)
    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined
    outer: for (;;) {
      pending ??= reader.read()
      pending.catch(() => {})
      let chunk: ReadableStreamReadResult<Uint8Array> | undefined
      if (drainUntil === undefined) chunk = await pending
      else {
        const left = drainUntil - Date.now()
        if (left <= 0) break
        let timer: ReturnType<typeof setTimeout> | undefined
        chunk = await Promise.race([
          pending,
          new Promise<undefined>((r) => {
            timer = setTimeout(() => r(undefined), left)
          }),
        ])
        clearTimeout(timer)
        if (!chunk) break
      }
      pending = undefined
      if (chunk.done) {
        lost = drainUntil === undefined
        break
      }
      buffer += decoder.decode(chunk.value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const lines = frame.split('\n')
        const data = lines
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n')
        const name = lines
          .find((l) => l.startsWith('event:'))
          ?.slice(6)
          .trim()
        if (name === 'ping' || name === 'ready') {
          try {
            const state = JSON.parse(data || '{}') as { active?: boolean }
            if (typeof state.active === 'boolean') active = state.active
          } catch {
            /* a heartbeat without a readable body is still a heartbeat */
          }
          if (!replayed) {
            replayed = true
            // After `after`, the stream may hold nothing at all; the stored run says where it is.
            await snapshot()
            if (opts.replayOnly) break outer
            if (view.run && SETTLED.has(view.run.status)) {
              drainUntil = Date.now()
              continue
            }
          }
          if (drainUntil === undefined && nobodyDriving()) {
            stalled = true
            break outer
          }
          continue
        }
        if (!data) continue
        const event = JSON.parse(data) as Event
        view = applyEvent(view, event)
        if (!opts.quiet) reportEvent(event, seenStage, progress, view.run?.options.budgetUsd)
        if (
          replayed &&
          drainUntil === undefined &&
          event.type === 'run.status' &&
          SETTLED.has(event.run.status)
        ) {
          drainUntil = Date.now() + SETTLE_DRAIN_MS
        }
      }
    }
  } catch (err) {
    if (err instanceof CliError) throw err
    // A stream that breaks mid-read (the daemon was stopped or killed) is a lost connection.
    if (!interrupted) lost = true
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await reader?.cancel().catch(() => {})
  }
  if (!interrupted && !lost && after >= 0) {
    try {
      await snapshot()
    } catch {
      /* keep streamed view */
    }
  }
  return { view, interrupted, active, lost, stalled }
}

/** The run as its whole event log describes it, without printing anything. */
export async function loadView(
  url: string,
  runId: string,
): Promise<{ view: RunView; active?: boolean }> {
  const { view, active } = await followRun(url, runId, { quiet: true, replayOnly: true })
  return { view, active }
}

function isBudgetPause(view: RunView): boolean {
  const run = view.run
  if (!run || run.status !== 'paused') return false
  return (
    /budget/i.test(view.pauseReason ?? '') ||
    run.costUsd >= run.options.budgetUsd ||
    view.stages.some((s) => s.status === 'paused' && s.error?.class === 'budget-exhausted')
  )
}

/** True when the run stopped because the stage named by `--until` finished. */
export function stoppedAtUntil(view: RunView): boolean {
  const run = view.run
  if (!run || run.status !== 'paused' || !run.options.until || isBudgetPause(view)) return false
  return view.stages.some((s) => s.kind === run.options.until && s.status === 'succeeded')
}

/** Exit code for a followed run: 0 on success or a requested `--until` stop, 1 otherwise. */
export function exitCodeFor(view: RunView): number {
  return view.run?.status === 'succeeded' || stoppedAtUntil(view) ? 0 : 1
}

export interface NextStepContext {
  url: string
  /** The command ran its own in-process daemon: there is no dashboard to point at afterwards. */
  embedded: boolean
  active?: boolean
  lost?: boolean
  stalled?: boolean
}

export interface NextStep {
  level: 'info' | 'warn'
  text: string
}

/** What the user can do now, as exact commands, for a run that stopped short of success. */
export function nextSteps(view: RunView, ctx: NextStepContext): NextStep[] {
  const run = view.run
  if (!run) return []
  const page = `${ctx.url}/runs/${run.id}`
  const orDashboard = ctx.embedded ? '' : ` or open ${page}`
  const steps: NextStep[] = []
  switch (run.status) {
    case 'waiting_human': {
      const stageId =
        view.pending?.stageId ?? view.stages.find((s) => s.status === 'waiting_human')?.id
      const choices = view.pending?.choices.map((c) => c.id).join('|') || 'approve|reject'
      const reason = view.pending?.reason ? `: ${view.pending.reason}` : ''
      steps.push({
        level: 'warn',
        text: `waiting for your decision${stageId ? ` on ${stageId}` : ''}${reason}`,
      })
      steps.push({
        level: 'warn',
        text: `answer with \`mpf answer ${run.id} ${stageId ?? '<stageId>'} <${choices}>\`${orDashboard}`,
      })
      break
    }
    case 'paused': {
      const spent = `$${run.costUsd.toFixed(2)} of $${run.options.budgetUsd} spent`
      if (isBudgetPause(view)) {
        const example = `+${Math.min(30, 500 - run.options.budgetUsd)}`
        steps.push({
          level: 'warn',
          text:
            run.costUsd < run.options.budgetUsd
              ? // A worker ran out of its share of the budget, or the cap was raised without resuming.
                `paused for budget (${spent}); continue under this cap with \`mpf resume ${run.id}\`, or raise it and continue with \`mpf budget ${run.id} +<usd>\`${orDashboard}`
              : run.options.budgetUsd >= 500
                ? `paused at its budget cap (${spent}); $500 is the ceiling for one run, so it cannot be raised further`
                : `paused at its budget cap (${spent}); add budget and continue with \`mpf budget ${run.id} +<usd>\` (e.g. ${example})${orDashboard}`,
        })
      } else if (stoppedAtUntil(view)) {
        steps.push({
          level: 'info',
          text: `stopped after "${run.options.until}" as requested; continue with \`mpf resume ${run.id}\`${orDashboard}`,
        })
      } else {
        const reason = view.pauseReason ? ` (${view.pauseReason})` : ''
        steps.push({
          level: 'warn',
          text: `paused${reason}; continue with \`mpf resume ${run.id}\`${orDashboard}`,
        })
      }
      break
    }
    case 'failed':
    case 'partial': {
      const stuck = view.stages.filter((s) => s.status === 'blocked' || s.status === 'failed')
      for (const s of stuck.slice(0, 5)) {
        steps.push({
          level: 'warn',
          text: `${s.status} ${s.id}${s.error ? `: ${s.error.message}` : ''}`,
        })
      }
      if (stuck[0]) {
        steps.push({
          level: 'info',
          text: `retry a stage and everything after it with \`mpf rerun ${run.id} ${stuck[0].id}\``,
        })
      }
      break
    }
    case 'running':
    case 'queued':
      if (ctx.lost) {
        steps.push({
          level: 'warn',
          text: `lost the connection to the daemon at ${ctx.url} before the run settled; check \`mpf status ${run.id}\`, and if the daemon stopped, continue with \`mpf resume ${run.id}\``,
        })
      } else if (ctx.stalled) {
        steps.push({
          level: 'warn',
          text: `still marked ${run.status}, but nothing is driving it any more; continue with \`mpf resume ${run.id}\``,
        })
      } else if (ctx.active === false) {
        steps.push(
          ctx.embedded
            ? {
                level: 'info',
                text: `driven by another process on this machine (an \`mpf port\` or \`mpf resume\` that is still running)`,
              }
            : {
                level: 'warn',
                text: `marked ${run.status}, but this daemon is not driving it; \`mpf resume ${run.id}\` picks it up here (and refuses if another process still holds the run)`,
              },
        )
      }
      break
    default:
      break
  }
  return steps
}

export function printNextSteps(view: RunView, ctx: NextStepContext): void {
  for (const step of nextSteps(view, ctx)) log[step.level](step.text)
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
