import { defineCommand } from 'citty'
import { join } from 'pathe'
import type { Run, RunView, Stage } from '@mpf/core'
import type { Daemon } from '@mpf/server'
import {
  CliError,
  SETTLED,
  api,
  checkFlags,
  closeEmbedded,
  config,
  ensureDaemon,
  exitCodeFor,
  followRun,
  guarded,
  loadView,
  log,
  printNextSteps,
  printSummary,
} from './shared.ts'

/** Run a command against the daemon (or an in-process one), closing the latter when done. */
async function withDaemon(
  runId: string | undefined,
  fn: (ctx: { url: string; embedded?: Daemon }) => Promise<void>,
): Promise<void> {
  await guarded(async () => {
    const cfg = await config()
    const ctx = await ensureDaemon(cfg)
    try {
      await fn(ctx)
    } finally {
      await closeEmbedded(ctx.embedded, runId)
    }
  })
}

function lastEventSeq(embedded: Daemon | undefined, runId: string): number {
  if (!embedded) return -1
  const events = embedded.store.listAllEvents(runId)
  return events.at(-1)?.seq ?? -1
}

async function followIfEmbedded(
  url: string,
  runId: string,
  embedded: Daemon | undefined,
  after: number,
) {
  if (!embedded) return
  log.info(`driving run in-process (dashboard while running: ${url}/runs/${runId})`)
  const { view, interrupted, active, lost, stalled } = await followRun(url, runId, {
    embedded,
    after,
  })
  if (interrupted) {
    process.exitCode = 130
    return
  }
  printSummary(view)
  printNextSteps(view, { url, embedded: true, active, lost, stalled })
  process.exitCode = exitCodeFor(view)
}

/** Where to watch a run the daemon is driving. */
function watchHint(url: string, runId: string): string {
  return `watch it with \`mpf follow ${runId}\` or at ${url}/runs/${runId}`
}

export const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Show a run and its stages' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(undefined, async ({ url, embedded }) => {
      const { view, active } = await loadView(url, args.run)
      const run = view.run
      if (!run) throw new CliError(`run ${args.run} has no recorded state`)
      log.info(
        `${run.id} ${run.status} $${run.costUsd.toFixed(2)} / $${run.options.budgetUsd} ${run.source.locator} -> ${run.targets.join(',')}`,
      )
      for (const s of view.stages) {
        const extra = s.error ? ` (${s.error.message})` : s.skipReason ? ` (${s.skipReason})` : ''
        console.log(`  ${s.status.padEnd(13)} ${s.id}${extra}`)
      }
      if (run.summary) console.log(`\nResult: ${run.summary}`)
      // The report may have run more than once; show the latest PORT.md per target.
      const readmes = new Map(
        view.artifacts
          .filter((a) => a.kind === 'port-readme')
          .map((a) => [String(a.meta.target ?? ''), a]),
      )
      for (const [target, a] of readmes)
        console.log(`  ${target.padEnd(8)} ${join(run.runDir, a.relPath)}`)
      printNextSteps(view, { url, embedded: Boolean(embedded), active })
    })
  },
})

export function parseBudgetArg(raw: string): { budgetUsd?: number; addUsd?: number } {
  const trimmed = raw.trim().replace(/^\$/, '')
  if (trimmed.startsWith('+')) {
    const text = trimmed.slice(1).replace(/^\$/, '')
    const addUsd = Number(text)
    if (!text || !Number.isFinite(addUsd) || addUsd <= 0)
      throw new CliError(`invalid budget addition "${raw}"; expected e.g. +30`)
    return { addUsd }
  }
  const budgetUsd = Number(trimmed)
  if (!trimmed || !Number.isFinite(budgetUsd) || budgetUsd <= 0)
    throw new CliError(`invalid budget "${raw}"; expected e.g. 60 or +30`)
  if (budgetUsd > 500) throw new CliError(`invalid budget "${raw}"; a run's cap is at most $500`)
  return { budgetUsd }
}

export const resumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description: 'Resume a paused run (also continues past a --until stop or raises --budget)',
  },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    budget: {
      type: 'string',
      description: 'New total cap (e.g. 60) or amount to add (e.g. +30) in USD before resuming',
    },
  },
  async run({ args, rawArgs }) {
    await withDaemon(args.run, async ({ url, embedded }) => {
      checkFlags(rawArgs, { budget: true })
      const body = args.budget ? JSON.stringify(parseBudgetArg(args.budget)) : undefined
      const after = lastEventSeq(embedded, args.run)
      const res = await api<{ run?: Run }>(url, `/runs/${args.run}/resume`, {
        method: 'POST',
        body,
      })
      const cap = args.budget && res.run ? ` (limit now $${res.run.options.budgetUsd})` : ''
      if (!embedded) {
        log.success(`resumed ${args.run}${cap}; ${watchHint(url, args.run)}`)
        return
      }
      log.success(`resumed ${args.run}${cap}`)
      await followIfEmbedded(url, args.run, embedded, after)
    })
  },
})

export const budgetCommand = defineCommand({
  meta: {
    name: 'budget',
    description: 'Add budget to a run (e.g. +30) or set a new total cap (e.g. 60) and resume it',
  },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    amount: {
      type: 'positional',
      description: 'Amount to add (e.g. +30) or new total budget in USD (e.g. 60)',
      required: true,
    },
    // Declared as `resume` because the parser reads `--no-resume` as "resume: false"; an option
    // named `no-resume` is never set, and the flag used to resume the run anyway.
    resume: {
      type: 'boolean',
      default: true,
      description: 'Resume the run after raising its cap (the default)',
      negativeDescription: 'Update the spending cap without resuming the run',
    },
  },
  async run({ args, rawArgs }) {
    await withDaemon(args.run, async ({ url, embedded }) => {
      checkFlags(rawArgs, { resume: true })
      const shouldResume = args.resume !== false
      const payload = { ...parseBudgetArg(args.amount), resume: shouldResume }
      const after = lastEventSeq(embedded, args.run)
      const before = await api<{ run: Run }>(url, `/runs/${args.run}`)
      const res = await api<{ ok: boolean; run?: Run }>(url, `/runs/${args.run}/budget`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      const run = res.run
      const capText = run ? ` (limit now $${run.options.budgetUsd})` : ''
      // The server resumes only a run that was stopped; one that kept running just has more room.
      const resumed = shouldResume && run?.status === 'running' && before.run.status !== 'running'
      if (resumed) {
        if (!embedded) {
          log.success(
            `updated budget for ${args.run}${capText} and resumed it; ${watchHint(url, args.run)}`,
          )
          return
        }
        log.success(`updated budget for ${args.run}${capText} and resumed it`)
        await followIfEmbedded(url, args.run, embedded, after)
        return
      }
      log.success(`updated budget for ${args.run}${capText}`)
      if (!run) return
      if (run.status === 'running' || run.status === 'queued') {
        log.info(`the run is ${run.status} and carries on under the new cap`)
      } else if (run.status === 'paused') {
        log.info(`the run stays paused; continue with \`mpf resume ${args.run}\``)
      } else if (shouldResume) {
        log.info(
          run.status === 'waiting_human'
            ? `the run is waiting for a decision, not for budget; \`mpf status ${args.run}\` shows how to answer`
            : `the run is ${run.status}, so there was nothing to resume`,
        )
      }
    })
  },
})

export const answerCommand = defineCommand({
  meta: {
    name: 'answer',
    description: 'Answer a stage that is waiting for a decision (approve, reject, accept)',
  },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    stage: {
      type: 'positional',
      description: 'Stage id, e.g. plan or critique:android',
      required: true,
    },
    choice: { type: 'positional', description: 'Choice id offered by the stage', required: true },
    note: { type: 'string', description: 'Optional note for the worker' },
  },
  async run({ args, rawArgs }) {
    await withDaemon(args.run, async ({ url, embedded }) => {
      checkFlags(rawArgs, { note: true })
      // The server takes any word that is not `reject` as a go-ahead, so a typo would approve.
      const { view } = await loadView(url, args.run)
      const problem = answerProblem(view, args.stage, args.choice)
      if (problem) throw new CliError(problem)
      const after = lastEventSeq(embedded, args.run)
      await api(url, `/runs/${args.run}/stages/${args.stage}/answer`, {
        method: 'POST',
        body: JSON.stringify({ choice: args.choice, note: args.note }),
      })
      if (args.choice === 'reject') {
        log.success(`answered ${args.stage} with "reject"; the run is cancelled`)
        return
      }
      if (!embedded) {
        log.success(`answered ${args.stage} with "${args.choice}"; ${watchHint(url, args.run)}`)
        return
      }
      log.success(`answered ${args.stage} with "${args.choice}"`)
      await followIfEmbedded(url, args.run, embedded, after)
    })
  },
})

/**
 * Why an answer cannot be sent, or undefined when it can. `approve` and `reject` are always
 * understood (scripts answer every checkpoint with them); anything else must be a choice the
 * stage offered.
 */
export function answerProblem(view: RunView, stageId: string, choice: string): string | undefined {
  const stage = view.stages.find((s) => s.id === stageId)
  if (!stage) {
    const waiting = view.stages.filter((s) => s.status === 'waiting_human').map((s) => s.id)
    return `run has no stage "${stageId}"${waiting.length ? `; waiting for an answer: ${waiting.join(', ')}` : ''}`
  }
  if (stage.status !== 'waiting_human') {
    const waiting = view.stages.filter((s) => s.status === 'waiting_human').map((s) => s.id)
    return `stage ${stageId} is ${stage.status}, not waiting for an answer${waiting.length ? `; waiting: ${waiting.join(', ')}` : ''}`
  }
  const offered = view.pending?.stageId === stageId ? view.pending.choices.map((c) => c.id) : []
  const accepted = new Set([...offered, 'approve', 'reject'])
  if (!accepted.has(choice)) {
    const list = offered.length ? offered : ['approve', 'reject']
    return `"${choice}" is not a choice ${stageId} offers; answer with one of: ${list.join(', ')}`
  }
  return undefined
}

export const rerunCommand = defineCommand({
  meta: { name: 'rerun', description: 'Re-run one stage and everything downstream of it' },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    stage: { type: 'positional', description: 'Stage id', required: true },
  },
  async run({ args }) {
    await withDaemon(args.run, async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      await api(url, `/runs/${args.run}/stages/${args.stage}/rerun`, { method: 'POST' })
      if (!embedded) {
        log.success(`re-running ${args.stage} and its dependents; ${watchHint(url, args.run)}`)
        return
      }
      log.success(`re-running ${args.stage} and its dependents`)
      await followIfEmbedded(url, args.run, embedded, after)
    })
  },
})

export const pauseCommand = defineCommand({
  meta: { name: 'pause', description: 'Pause an active run driven by the daemon' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(undefined, async ({ url, embedded }) => {
      if (embedded) {
        throw new CliError(
          'no daemon is running; `mpf pause` requires a run driven by `mpf serve` (press Ctrl-C in the terminal that is driving the run instead)',
        )
      }
      const { run } = await api<{ run: Run }>(url, `/runs/${args.run}`)
      if (run.status !== 'running' && run.status !== 'queued') {
        throw new CliError(`run ${args.run} is ${run.status}; only a running run can be paused`)
      }
      await api(url, `/runs/${args.run}/pause`, { method: 'POST' })
      log.success(`paused ${args.run}; resume later with \`mpf resume ${args.run}\``)
    })
  },
})

export const cancelCommand = defineCommand({
  meta: { name: 'cancel', description: 'Cancel a running, paused, or waiting run' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(undefined, async ({ url }) => {
      const { run } = await api<{ run: Run }>(url, `/runs/${args.run}`)
      if (['succeeded', 'partial', 'failed', 'cancelled'].includes(run.status)) {
        throw new CliError(`run ${args.run} is already ${run.status}; nothing to cancel`)
      }
      await api(url, `/runs/${args.run}/cancel`, { method: 'POST' })
      log.success(`cancelled ${args.run}`)
    })
  },
})

export const followCommand = defineCommand({
  meta: { name: 'follow', description: 'Follow an active run in the terminal until it settles' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(undefined, async ({ url, embedded }) => {
      const snap = await api<{ run: Run; active?: boolean }>(url, `/runs/${args.run}`)
      const done = SETTLED.has(snap.run.status)
      if (done) log.info(`run ${snap.run.id} is already ${snap.run.status}`)
      else if (embedded) {
        throw new CliError(
          `no daemon is running, so there is nothing to follow: run ${args.run} is ${snap.run.status} in another process on this machine (its own terminal shows its progress)`,
        )
      } else if (snap.active === false) {
        const { view } = await loadView(url, args.run)
        printSummary(view)
        printNextSteps(view, { url, embedded: false, active: false })
        process.exitCode = 1
        return
      } else log.info(`following ${args.run} (${url}/runs/${args.run})`)
      // A settled run is read quietly: its history is not news, its state and next step are.
      const { view, interrupted, active, lost, stalled } = await followRun(url, args.run, {
        quiet: done,
        replayOnly: done,
      })
      if (interrupted) return
      printSummary(view)
      printNextSteps(view, { url, embedded: Boolean(embedded), active, lost, stalled })
      process.exitCode = exitCodeFor(view)
    })
  },
})

export const instructCommand = defineCommand({
  meta: { name: 'instruct', description: 'Queue an instruction for a running or upcoming stage' },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    stage: { type: 'positional', description: 'Stage id', required: true },
    text: { type: 'positional', description: 'Instruction text', required: true },
  },
  async run({ args }) {
    await withDaemon(undefined, async ({ url, embedded }) => {
      if (embedded) {
        throw new CliError(
          'no daemon is running; `mpf instruct` only reaches an active run driven by `mpf serve`',
        )
      }
      if (!args.text.trim()) throw new CliError('the instruction text is empty')
      const { stages } = await api<{ stages: Stage[] }>(url, `/runs/${args.run}`)
      const stage = stages.find((s) => s.id === args.stage)
      if (!stage) {
        throw new CliError(
          `run has no stage "${args.stage}"; its stages: ${stages.map((s) => s.id).join(', ')}`,
        )
      }
      await api(url, `/runs/${args.run}/stages/${args.stage}/instruct`, {
        method: 'POST',
        body: JSON.stringify({ text: args.text }),
      })
      log.success(`instruction queued for ${args.stage}`)
      if (['succeeded', 'skipped', 'cancelled'].includes(stage.status)) {
        log.warn(
          `${args.stage} is already ${stage.status}; the instruction is only read if the stage runs again (\`mpf rerun ${args.run} ${args.stage}\`)`,
        )
      }
    })
  },
})
