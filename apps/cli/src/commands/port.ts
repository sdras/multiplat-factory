import { defineCommand, type ArgsDef } from 'citty'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'pathe'
import {
  CoreMode,
  LlmProvider,
  Platform,
  STAGE_CATALOG,
  type CreateRunInput,
  type Run,
  type Target,
} from '@mpf/core'
import {
  CliError,
  api,
  checkFlags,
  closeEmbedded,
  config,
  ensureDaemon,
  exitCodeFor,
  followRun,
  guarded,
  log,
  printNextSteps,
  printSummary,
} from './shared.ts'

const PORT_ARGS = {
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
} satisfies ArgsDef

export const portCommand = defineCommand({
  meta: { name: 'port', description: 'Port a source app to one or more targets' },
  args: PORT_ARGS,
  async run({ args, rawArgs }) {
    await guarded(async () => {
      checkFlags(rawArgs, PORT_ARGS)
      const input = portInput(args)
      const cfg = await config()
      const { url, embedded } = await ensureDaemon(cfg)
      let runId: string | undefined
      try {
        if (args.detach && embedded) {
          throw new CliError('--detach requires a running daemon; start one first with `mpf serve`')
        }
        const run = await api<Run>(url, '/runs', { method: 'POST', body: JSON.stringify(input) })
        runId = run.id
        log.success(
          `run ${run.id} created (${run.targets.join(', ')}; budget cap $${run.options.budgetUsd})`,
        )
        if (embedded) log.info(`dashboard (live while this command runs): ${url}/runs/${run.id}`)
        else log.info(`dashboard: ${url}/runs/${run.id}`)
        if (args.detach) {
          log.info(
            `follow it with \`mpf follow ${run.id}\`; check it with \`mpf status ${run.id}\``,
          )
          return
        }
        const { view, interrupted, active, lost, stalled } = await followRun(url, run.id, {
          embedded,
        })
        if (interrupted) {
          if (embedded) process.exitCode = 130
          return
        }
        printSummary(view)
        printNextSteps(view, { url, embedded: Boolean(embedded), active, lost, stalled })
        process.exitCode = exitCodeFor(view)
      } finally {
        await closeEmbedded(embedded, runId)
      }
    })
  },
})

type PortArgs = Partial<
  Record<
    | 'source'
    | 'to'
    | 'budget'
    | 'provider'
    | 'model'
    | 'cheap-model'
    | 'base-url'
    | 'core'
    | 'until'
    | 'web-framework',
    string
  > &
    Record<'yes' | 'pause-before-fix' | 'fake', boolean>
>

const WEB_FRAMEWORKS = ['vanilla', 'react', 'vue', 'svelte'] as const
type WebFramework = (typeof WEB_FRAMEWORKS)[number]
/** What the ingest stage clones; anything else is a local path. */
const SOURCE_URL = /^(https?:\/\/|git@)/

function oneOf<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliError(`invalid ${flag} "${value}"; choose one of: ${allowed.join(', ')}`)
  }
  return value as T
}

/** Check the command line and turn it into the body of `POST /runs`; throws a `CliError`. */
export function portInput(args: PortArgs): CreateRunInput {
  const source = String(args.source ?? '').trim()
  if (!source) throw new CliError('give the source app as a path or a git URL')
  let locator = source
  if (!SOURCE_URL.test(source)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
      throw new CliError(
        `unsupported source URL "${source}"; use an https:// or git@ URL, or a local path`,
      )
    }
    locator = resolve(source)
    if (!existsSync(locator)) throw new CliError(`source path does not exist: ${locator}`)
    if (!statSync(locator).isDirectory()) {
      throw new CliError(`source path is not a directory: ${locator}`)
    }
  }

  const platforms: readonly string[] = Platform.options
  const targets = [
    ...new Set(
      String(args.to ?? '')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  if (!targets.length) throw new CliError(`--to needs at least one of: ${platforms.join(', ')}`)
  const unknown = targets.filter((t) => !platforms.includes(t))
  if (unknown.length) {
    throw new CliError(
      `unknown target${unknown.length === 1 ? '' : 's'} ${unknown.map((t) => `"${t}"`).join(', ')}; --to takes a comma-separated list of: ${platforms.join(', ')}`,
    )
  }

  let budgetUsd: number | undefined
  if (args.budget !== undefined) {
    const text = String(args.budget).trim().replace(/^\$/, '')
    budgetUsd = Number(text)
    if (!text || !Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 500) {
      throw new CliError(
        `invalid --budget "${args.budget}"; give a cap in USD above 0 and at most 500 (e.g. --budget 60)`,
      )
    }
  }

  const coreMode =
    args.core === undefined ? undefined : oneOf('--core', args.core, CoreMode.options)
  const webFramework =
    args['web-framework'] === undefined
      ? undefined
      : oneOf('--web-framework', args['web-framework'], WEB_FRAMEWORKS)
  const provider =
    args.provider === undefined
      ? undefined
      : oneOf('--provider', args.provider, ['auto', ...LlmProvider.options] as const)

  const kinds = Object.keys(STAGE_CATALOG)
  if (args.until !== undefined && !kinds.includes(args.until)) {
    const kind = args.until.split(':')[0]!
    throw new CliError(
      kinds.includes(kind)
        ? `--until takes a stage kind, not a stage id: use --until ${kind} (the run stops after the first "${kind}" stage that succeeds)`
        : `unknown stage "${args.until}" for --until; choose one of: ${kinds.join(', ')}`,
    )
  }

  return {
    source: { locator },
    targets: targets as Target[],
    options: {
      ...(budgetUsd !== undefined ? { budgetUsd } : {}),
      ...(provider || args['base-url']
        ? {
            llm: {
              ...(provider ? { provider } : {}),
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
      ...(coreMode ? { coreMode } : {}),
      ...(args.yes
        ? { checkpoints: { planApproval: false, beforeFixLoop: false } }
        : args['pause-before-fix']
          ? { checkpoints: { planApproval: true, beforeFixLoop: true } }
          : {}),
      ...(args.until ? { until: args.until } : {}),
      ...(webFramework ? { webFramework: webFramework satisfies WebFramework } : {}),
      fake: Boolean(args.fake),
    },
  }
}
