import { defineCommand } from 'citty'
import { join } from 'pathe'
import type { Artifact, Run, Stage } from '@mpf/core'
import type { Daemon } from '@mpf/server'
import { api, config, ensureDaemon, followRun, log, printSummary } from './shared.ts'

async function withDaemon<T>(
  fn: (ctx: { url: string; embedded?: Daemon }) => Promise<T>,
): Promise<T> {
  const cfg = await config()
  const ctx = await ensureDaemon(cfg)
  try {
    return await fn(ctx)
  } finally {
    await ctx.embedded?.close()
  }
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
  const { view, interrupted } = await followRun(url, runId, { embedded, after })
  if (interrupted) {
    process.exitCode = 130
    return
  }
  printSummary(view)
  if (view.run?.status !== 'succeeded') process.exitCode = 1
}

export const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Show a run and its stages' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(async ({ url }) => {
      const { run, stages, artifacts } = await api<{
        run: Run
        stages: Stage[]
        artifacts: Artifact[]
      }>(url, `/runs/${args.run}`)
      log.info(
        `${run.id} ${run.status} $${run.costUsd.toFixed(2)} ${run.source.locator} -> ${run.targets.join(',')}`,
      )
      for (const s of stages) {
        const extra = s.error ? ` (${s.error.message})` : s.skipReason ? ` (${s.skipReason})` : ''
        console.log(`  ${s.status.padEnd(13)} ${s.id}${extra}`)
      }
      if (run.summary) console.log(`\nResult: ${run.summary}`)
      // The report may have run more than once; show the latest PORT.md per target.
      const readmes = new Map(
        artifacts
          .filter((a) => a.kind === 'port-readme')
          .map((a) => [String(a.meta.target ?? ''), a]),
      )
      for (const [target, a] of readmes)
        console.log(`  ${target.padEnd(8)} ${join(run.runDir, a.relPath)}`)
    })
  },
})

function parseBudgetArg(raw: string): { budgetUsd?: number; addUsd?: number } {
  const trimmed = raw.trim().replace(/^\$/, '')
  if (trimmed.startsWith('+')) {
    const addUsd = Number(trimmed.slice(1).replace(/^\$/, ''))
    if (!Number.isFinite(addUsd) || addUsd <= 0)
      throw new Error(`invalid budget addition "${raw}"; expected e.g. +30`)
    return { addUsd }
  }
  const budgetUsd = Number(trimmed)
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0)
    throw new Error(`invalid budget "${raw}"; expected e.g. 60 or +30`)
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
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      const body = args.budget ? JSON.stringify(parseBudgetArg(args.budget)) : undefined
      await api(url, `/runs/${args.run}/resume`, { method: 'POST', body })
      if (!embedded) {
        log.success(`resumed ${args.run}; follow it at ${url}/runs/${args.run}`)
        return
      }
      log.success(`resumed ${args.run}`)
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
    'no-resume': {
      type: 'boolean',
      description: 'Update the spending cap without automatically resuming the run',
    },
  },
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      const shouldResume = !args['no-resume']
      const payload = { ...parseBudgetArg(args.amount), resume: shouldResume }
      const res = await api<{ ok: boolean; run?: Run }>(url, `/runs/${args.run}/budget`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      const cap = res.run?.options.budgetUsd
      const capText = cap !== undefined ? ` (limit now $${cap})` : ''
      if (!shouldResume || res.run?.status === 'running') {
        if (!embedded) {
          log.success(
            shouldResume
              ? `updated budget for ${args.run}${capText}; follow it at ${url}/runs/${args.run}`
              : `updated budget for ${args.run}${capText}`,
          )
          return
        }
        log.success(`updated budget for ${args.run}${capText}`)
        if (shouldResume) await followIfEmbedded(url, args.run, embedded, after)
        return
      }
      log.success(`updated budget for ${args.run}${capText}`)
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
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      await api(url, `/runs/${args.run}/stages/${args.stage}/answer`, {
        method: 'POST',
        body: JSON.stringify({ choice: args.choice, note: args.note }),
      })
      log.success(`answered ${args.stage} with "${args.choice}"`)
      if (args.choice !== 'reject') await followIfEmbedded(url, args.run, embedded, after)
    })
  },
})

export const rerunCommand = defineCommand({
  meta: { name: 'rerun', description: 'Re-run one stage and everything downstream of it' },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    stage: { type: 'positional', description: 'Stage id', required: true },
  },
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      await api(url, `/runs/${args.run}/stages/${args.stage}/rerun`, { method: 'POST' })
      if (!embedded) {
        log.success(
          `re-running ${args.stage} and its dependents; follow it at ${url}/runs/${args.run}`,
        )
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
    await withDaemon(async ({ url, embedded }) => {
      if (embedded) {
        log.error('no daemon is running; `mpf pause` requires a run driven by `mpf serve`')
        process.exitCode = 1
        return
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
    await withDaemon(async ({ url }) => {
      await api(url, `/runs/${args.run}/cancel`, { method: 'POST' })
      log.success(`cancelled ${args.run}`)
    })
  },
})

export const followCommand = defineCommand({
  meta: { name: 'follow', description: 'Follow an active run in the terminal until it settles' },
  args: { run: { type: 'positional', description: 'Run id', required: true } },
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const snap = await api<{ run: Run; stages: Stage[]; artifacts: Artifact[] }>(
        url,
        `/runs/${args.run}`,
      )
      const settled = new Set([
        'succeeded',
        'partial',
        'failed',
        'cancelled',
        'waiting_human',
        'paused',
      ])
      if (settled.has(snap.run.status)) {
        log.info(`run ${snap.run.id} is already ${snap.run.status}`)
        printSummary({
          run: snap.run,
          stages: snap.stages,
          artifacts: snap.artifacts,
          tests: [],
          verdicts: [],
          transcripts: {},
          partialFlows: {},
          lastSeq: -1,
        })
        if (snap.run.status !== 'succeeded') process.exitCode = 1
        return
      }
      if (embedded) {
        log.error(
          `no daemon is running; start \`mpf serve\` or run \`mpf resume ${args.run}\` to continue this run`,
        )
        process.exitCode = 1
        return
      }
      log.info(`following ${args.run} (${url}/runs/${args.run})`)
      const { view, interrupted } = await followRun(url, args.run)
      if (interrupted) return
      printSummary(view)
      if (view.run?.status !== 'succeeded') process.exitCode = 1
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
    await withDaemon(async ({ url, embedded }) => {
      if (embedded) {
        log.error(
          'no daemon is running; `mpf instruct` only reaches an active run driven by `mpf serve`',
        )
        process.exitCode = 1
        return
      }
      await api(url, `/runs/${args.run}/stages/${args.stage}/instruct`, {
        method: 'POST',
        body: JSON.stringify({ text: args.text }),
      })
      log.success(`instruction queued for ${args.stage}`)
    })
  },
})
