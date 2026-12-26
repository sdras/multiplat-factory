import { defineCommand } from 'citty'
import { runDoctor } from '@mpf/harness'
import {
  defaultModelsFor,
  isTrustedModel,
  resolveLlm,
  type ModelConfig,
  type ToolchainCheck,
} from '@mpf/core'
import { describeProbe, probeModel } from '@mpf/llm'
import { config } from './shared.ts'

const ICON: Record<ToolchainCheck['status'], string> = { ok: '✔', warn: '▲', missing: '✘' }

function fixForOs(fix: ToolchainCheck['fix'], os: string): string | undefined {
  if (!fix) return undefined
  if (os === 'darwin') return fix.brew ?? fix.manual ?? fix.apt ?? fix.winget
  if (os === 'linux') return fix.apt ?? fix.manual ?? fix.brew ?? fix.winget
  if (os === 'win32') return fix.winget ?? fix.manual ?? fix.brew ?? fix.apt
  return fix.manual ?? fix.brew ?? fix.apt ?? fix.winget
}

export const doctorCommand = defineCommand({
  meta: {
    name: 'doctor',
    description: 'Check toolchains and credentials; explain what each gap disables',
  },
  args: {
    json: { type: 'boolean', description: 'Print the report as JSON' },
    probe: {
      type: 'boolean',
      description:
        'Run a short tool task on each configured model that is not a known frontier tier (a few cents on a paid provider)',
    },
  },
  async run({ args }) {
    const cfg = await config()
    const report = await runDoctor(cfg)
    const missing = report.checks.filter((c) => c.status === 'missing')
    if (missing.length) process.exitCode = 1

    if (args.json) {
      const probes = args.probe ? await collectProbes(cfg) : undefined
      if (probes?.some((p) => p.level === 'error')) process.exitCode = 1
      console.log(JSON.stringify(probes ? { ...report, probes } : report, null, 2))
      return
    }
    console.log(
      `multiplat-factory doctor  (${report.host.os}/${report.host.arch}, node ${report.host.node})\n`,
    )
    for (const c of report.checks) {
      console.log(`${ICON[c.status]} ${c.label.padEnd(20)} ${c.detail}`)
      if (c.status !== 'ok' && c.fix) {
        const hint = fixForOs(c.fix, report.host.os)
        if (hint) console.log(`    fix: ${hint}`)
      }
    }
    console.log(`\nTargets available here: ${report.availableTargets.join(', ') || 'none'}`)
    console.log(`Model backend: ${report.llmBackend}`)
    if (args.probe) {
      const probes = await collectProbes(cfg)
      console.log('')
      for (const p of probes) {
        const icon = p.level === 'ok' ? ICON.ok : p.level === 'warn' ? ICON.warn : ICON.missing
        console.log(`${icon} ${p.summary}`)
        if (p.level === 'error') process.exitCode = 1
      }
    }
  },
})

interface ProbeEntry {
  model: string
  roles: Array<keyof ModelConfig>
  level: 'ok' | 'warn' | 'error'
  summary: string
}

/** The same check a run makes before its first worker, for every distinct configured model. */
async function collectProbes(cfg: Awaited<ReturnType<typeof config>>): Promise<ProbeEntry[]> {
  const llm = resolveLlm(cfg.llm)
  const models = { ...defaultModelsFor(llm), ...cfg.models }
  const roles = (['generate', 'critic', 'cheap'] as const).filter((r) => models[r])
  const byModel = new Map<string, Array<keyof ModelConfig>>()
  for (const role of roles)
    byModel.set(models[role]!, [...(byModel.get(models[role]!) ?? []), role])
  const results: ProbeEntry[] = []
  for (const [model, forRoles] of byModel) {
    if (isTrustedModel(model)) {
      results.push({
        model,
        roles: forRoles,
        level: 'ok',
        summary: `${model} (${forRoles.join(', ')}): a frontier tier, no probe needed`,
      })
      continue
    }
    if (llm.backend === 'agent-sdk') {
      results.push({
        model,
        roles: forRoles,
        level: 'warn',
        summary: `${model} (${forRoles.join(', ')}): not probed on the Claude backend`,
      })
      continue
    }
    const probe = await probeModel({ llm: cfg.llm, model, role: forRoles[0] })
    results.push({
      model,
      roles: forRoles,
      level: probe.level,
      summary: describeProbe(probe),
    })
  }
  return results
}
