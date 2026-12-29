import { defineCommand } from 'citty'
import { RunStatus, type Run } from '@mpf/core'
import {
  CliError,
  api,
  checkFlags,
  closeEmbedded,
  config,
  describeRun,
  ensureDaemon,
  guarded,
} from './shared.ts'

/** How many runs to read when filtering by status, so the filter sees more than the newest page. */
const FILTER_SCAN = 500

export const runsCommand = defineCommand({
  meta: { name: 'runs', description: 'List runs' },
  args: {
    status: {
      type: 'string',
      description: 'Filter by status (e.g. running, waiting_human, paused, succeeded, failed)',
    },
    limit: { type: 'string', description: 'Maximum number of runs to show (default 100)' },
    json: { type: 'boolean', description: 'Print the runs list as JSON' },
  },
  async run({ args, rawArgs }) {
    await guarded(async () => {
      checkFlags(rawArgs, { status: true, limit: true, json: true })
      const statuses: readonly string[] = RunStatus.options
      if (args.status !== undefined && !statuses.includes(args.status)) {
        throw new CliError(`unknown status "${args.status}"; choose one of: ${statuses.join(', ')}`)
      }
      const limit = args.limit === undefined ? 100 : Number(args.limit)
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new CliError(`invalid --limit "${args.limit}"; give a whole number above 0`)
      }
      const cfg = await config()
      const { url, embedded } = await ensureDaemon(cfg)
      try {
        // The filter applies before the limit: `--status paused --limit 5` is five paused runs.
        const scan = args.status ? Math.max(limit, FILTER_SCAN) : limit
        const listed = await api<{ runs: Run[]; activeIds?: string[] }>(
          url,
          `/runs?limit=${scan}&include=stages`,
        )
        let runs = listed.runs
        if (args.status) runs = runs.filter((r) => r.status === args.status).slice(0, limit)
        if (args.json) {
          console.log(JSON.stringify(runs, null, 2))
          return
        }
        if (!runs.length)
          console.log(args.status ? `no runs with status "${args.status}"` : 'no runs yet')
        const active = listed.activeIds && new Set(listed.activeIds)
        for (const r of runs) console.log(describeRun(r, runNote(r, active, Boolean(embedded))))
      } finally {
        await closeEmbedded(embedded)
      }
    })
  },
})

/** A short flag for the states a status word alone hides. */
export function runNote(run: Run, active: Set<string> | undefined, embedded: boolean): string {
  if (run.status === 'paused' && run.costUsd >= run.options.budgetUsd) return '  (at budget cap)'
  if ((run.status === 'running' || run.status === 'queued') && active && !active.has(run.id)) {
    // Without a daemon, a run still marked running is held by another live process: the
    // in-process daemon this command started has already paused the ones nobody holds.
    return embedded ? '  (driven by another process)' : '  (not driven by the daemon)'
  }
  return ''
}
