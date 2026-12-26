import { defineCommand } from 'citty'
import type { Run } from '@mpf/core'
import { api, config, describeRun, ensureDaemon } from './shared.ts'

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
  async run({ args }) {
    const cfg = await config()
    const { url, embedded } = await ensureDaemon(cfg)
    try {
      const limit = args.limit ? Number(args.limit) : 100
      const query = Number.isFinite(limit) && limit > 0 ? `?limit=${Math.floor(limit)}` : ''
      let runs = await api<Run[]>(url, `/runs${query}`)
      if (args.status) runs = runs.filter((r) => r.status === args.status)
      if (args.json) {
        console.log(JSON.stringify(runs, null, 2))
        return
      }
      if (!runs.length)
        console.log(args.status ? `no runs with status "${args.status}"` : 'no runs yet')
      for (const r of runs) console.log(describeRun(r))
    } finally {
      await embedded?.close()
    }
  },
})
