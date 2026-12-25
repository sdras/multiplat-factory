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

export const resumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description: 'Resume a paused run (also continues past a --until stop or raises --budget)',
  },
  args: {
    run: { type: 'positional', description: 'Run id', required: true },
    budget: { type: 'string', description: 'Raise the run spending cap in USD before resuming' },
  },
  async run({ args }) {
    await withDaemon(async ({ url, embedded }) => {
      const after = lastEventSeq(embedded, args.run)
      const body = args.budget ? JSON.stringify({ budgetUsd: Number(args.budget) }) : undefined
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
