import { defineCommand } from 'citty'
import { resolve } from 'pathe'
import type { Run } from '@mpf/core'
import { api, config, ensureDaemon, followRun, log, printSummary } from './shared.ts'

export const portCommand = defineCommand({
  meta: { name: 'port', description: 'Port a source app to one or more targets' },
  args: {
    source: {
      type: 'positional',
      description: 'Path or git URL of the source app',
      required: true,
    },
    to: { type: 'string', description: 'Comma-separated targets: web,ios,android', required: true },
    budget: { type: 'string', description: 'Budget cap in USD' },
    provider: {
      type: 'string',
      description:
        'Model provider: anthropic | openai | gemini | ollama | openrouter | custom (default: the config, else whatever has credentials)',
    },
    model: {
      type: 'string',
      description: 'Model for generation and review (overrides the config)',
    },
    'cheap-model': {
      type: 'string',
      description: 'Model for small tasks such as the project chat',
    },
    'base-url': {
      type: 'string',
      description: 'Chat-completions URL of a custom or self-hosted server',
    },
    core: { type: 'string', description: 'Shared WASM core: auto | always | never' },
    yes: { type: 'boolean', description: 'Skip human checkpoints (auto-approve the plan)' },
    'pause-before-fix': {
      type: 'boolean',
      description: 'Pause before the first paid fix round of build or test stages',
    },
    fake: {
      type: 'boolean',
      description: 'Run the fake pipeline (no LLM, no toolchains) to exercise the factory',
    },
    detach: { type: 'boolean', description: 'Create the run and return immediately' },
    until: {
      type: 'string',
      description: 'Stop after this stage kind (e.g. plan) and leave the run paused',
    },
    'web-framework': {
      type: 'string',
      description:
        'Web target flavor: vanilla | react | vue | svelte (default: what the plan suggests)',
    },
  },
  async run({ args }) {
    const cfg = await config()
    const targets = String(args.to)
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    const locator = /^(?:https?:|git@)/.test(args.source) ? args.source : resolve(args.source)
    const { url, embedded } = await ensureDaemon(cfg)
    try {
      if (args.detach && embedded) {
        log.error('--detach requires a running daemon; start one first with `mpf serve`')
        process.exitCode = 1
        return
      }
      const run = await api<Run>(url, '/runs', {
        method: 'POST',
        body: JSON.stringify({
          source: { locator },
          targets,
          options: {
            ...(args.budget ? { budgetUsd: Number(args.budget) } : {}),
            ...(args.provider || args['base-url']
              ? {
                  llm: {
                    ...(args.provider ? { provider: args.provider } : {}),
                    ...(args['base-url'] ? { baseUrl: args['base-url'] } : {}),
                  },
                }
              : {}),
            ...(args.model || args['cheap-model']
              ? {
                  models: {
                    ...(args.model ? { generate: args.model, critic: args.model } : {}),
                    ...(args['cheap-model'] ? { cheap: args['cheap-model'] } : {}),
                  },
                }
              : {}),
            ...(args.core ? { coreMode: args.core } : {}),
            ...(args.yes
              ? { checkpoints: { planApproval: false, beforeFixLoop: false } }
              : args['pause-before-fix']
                ? { checkpoints: { planApproval: true, beforeFixLoop: true } }
                : {}),
            ...(args.until ? { until: args.until } : {}),
            ...(args['web-framework'] ? { webFramework: args['web-framework'] } : {}),
            fake: Boolean(args.fake),
          },
        }),
      })
      log.success(`run ${run.id} created (${run.targets.join(', ')})`)
      if (embedded) log.info(`dashboard (live while this command runs): ${url}/runs/${run.id}`)
      else log.info(`dashboard: ${url}/runs/${run.id}`)
      if (args.detach) return
      const { view, interrupted } = await followRun(url, run.id, { embedded })
      if (interrupted) {
        if (embedded) process.exitCode = 130
        return
      }
      printSummary(view)
      const stoppedAsAsked = args.until && view.run?.status === 'paused'
      if (stoppedAsAsked) {
        log.success(
          embedded
            ? `stopped after "${args.until}" as requested; run \`mpf resume ${run.id}\` to continue`
            : `stopped after "${args.until}" as requested; run \`mpf resume ${run.id}\` or resume at ${url}/runs/${run.id}`,
        )
      } else if (view.run?.status === 'paused' && view.run.costUsd >= view.run.options.budgetUsd) {
        log.warn(
          `run paused after reaching its $${view.run.options.budgetUsd} budget cap ($${view.run.costUsd.toFixed(2)} spent); run \`mpf budget ${run.id} +30\` to add budget and continue`,
        )
      }
      if (view.run?.status !== 'succeeded' && !stoppedAsAsked) process.exitCode = 1
    } finally {
      await embedded?.close()
    }
  },
})
