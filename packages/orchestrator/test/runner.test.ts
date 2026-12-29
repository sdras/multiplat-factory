import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MpfConfig,
  RunEventBus,
  SqliteRunStore,
  applyEvents,
  emptyView,
  type Event,
} from '@mpf/core'
import { Orchestrator } from '../src/runner.ts'
import { fakeRegistry } from '../src/stages/fake.ts'

function make() {
  const store = new SqliteRunStore(':memory:')
  const bus = new RunEventBus(store)
  const events: Event[] = []
  bus.subscribeAll((e) => events.push(e))
  const orch = new Orchestrator({
    store,
    bus,
    config: MpfConfig.parse({}),
    registry: fakeRegistry(0.02),
    dataDir: mkdtempSync(join(tmpdir(), 'mpf-test-')),
  })
  return { store, bus, events, orch }
}

describe('Orchestrator with the fake pipeline', () => {
  it('runs a two-target port to completion and emits the expected events', async () => {
    const { store, events, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['ios', 'android'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    await orch.start(run.id)
    const final = store.getRun(run.id)!
    expect(final.status).toBe('succeeded')
    const stages = store.listStages(run.id)
    expect(stages.every((s) => s.status === 'succeeded' || s.status === 'skipped')).toBe(true)
    expect(stages.find((s) => s.id === 'fix:ios')?.status).toBe('skipped')
    expect(final.costUsd).toBeGreaterThan(0)

    const types = new Set(events.map((e) => e.type))
    for (const t of [
      'run.status',
      'stage.status',
      'agent.message',
      'proc.started',
      'test.result',
      'critic.verdict',
      'artifact.added',
      'cost.update',
    ]) {
      expect(types.has(t as Event['type'])).toBe(true)
    }
    const view = applyEvents(emptyView(), store.listEvents(run.id))
    expect(view.run?.status).toBe('succeeded')
    expect(view.tests).toHaveLength(2)
    expect(view.verdicts).toHaveLength(2)
    expect(view.artifacts.map((a) => a.kind)).toEqual(['port-readme'])
  })

  it('skips the core chain in auto mode when the analyzer finds too little logic', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'auto' },
    })
    await orch.start(run.id)
    const byId = new Map(store.listStages(run.id).map((s) => [s.id, s]))
    expect(byId.get('core.extract')?.status).toBe('skipped')
    expect(byId.get('core.build')?.status).toBe('skipped')
    expect(byId.get('generate:web')?.status).toBe('succeeded')
    expect(store.getRun(run.id)?.status).toBe('succeeded')
  })

  it('pauses at the plan checkpoint, then continues after approval', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { coreMode: 'never' },
    })
    await orch.start(run.id)
    expect(store.getRun(run.id)?.status).toBe('waiting_human')
    expect(store.getStage(run.id, 'plan')?.status).toBe('waiting_human')
    await orch.answer(run.id, 'plan', 'approve', 'keep the tab bar')
    expect(store.getRun(run.id)?.status).toBe('succeeded')
  })

  it('cancels a run in flight', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    const done = orch.start(run.id)
    await new Promise((r) => setTimeout(r, 15))
    orch.cancel(run.id)
    await done
    expect(store.getRun(run.id)?.status).toBe('cancelled')
    expect(store.listStages(run.id).some((s) => s.status === 'running')).toBe(false)
  })

  it('requeues a stage left running by a process that died, then finishes the run', async () => {
    const { store, bus, events, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    // Simulate a process that started `ingest` and then disappeared: the store says running, nobody owns it.
    const ingest = store.getStage(run.id, 'ingest')!
    store.upsertStage({
      ...ingest,
      status: 'running',
      attempt: 1,
      startedAt: new Date().toISOString(),
    })
    store.updateRun({ ...store.getRun(run.id)!, status: 'running' })
    // A fresh orchestrator over the same store is what a restarted daemon or a resume script is.
    const fresh = new Orchestrator({
      store,
      bus,
      config: MpfConfig.parse({}),
      registry: fakeRegistry(0.02),
      dataDir: mkdtempSync(join(tmpdir(), 'mpf-test-')),
    })
    await fresh.resume(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'ingest')?.status).toBe('succeeded')
    expect(
      events.some(
        (e) =>
          e.type === 'log' &&
          /ingest was interrupted by a stopped process; requeued/.test(e.message),
      ),
    ).toBe(true)
  })

  it('pauses and resumes without consuming attempts', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    const first = orch.start(run.id)
    await new Promise((r) => setTimeout(r, 15))
    orch.pause(run.id)
    await first
    expect(store.getRun(run.id)?.status).toBe('paused')
    const paused = store.listStages(run.id).filter((s) => s.status === 'paused')
    expect(paused.length).toBeGreaterThan(0)
    await orch.resume(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.listStages(run.id).every((s) => s.attempt <= 2)).toBe(true)
  })

  it('applies config.effort, forwards plan approval notes to generate stages, and writes fake PORT.md', async () => {
    const store = new SqliteRunStore(':memory:')
    const bus = new RunEventBus(store)
    const orch = new Orchestrator({
      store,
      bus,
      config: MpfConfig.parse({ effort: { generate: 'high', critic: 'medium' } }),
      registry: fakeRegistry(0.02),
      dataDir: mkdtempSync(join(tmpdir(), 'mpf-test-')),
    })
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: true }, coreMode: 'never' },
    })
    expect(run.options.effort).toEqual({ generate: 'high', critic: 'medium' })

    await orch.start(run.id)
    expect(store.getRun(run.id)?.status).toBe('waiting_human')

    await orch.answer(run.id, 'plan', 'approve', 'Use native navigation bars')
    expect(store.getRun(run.id)?.status).toBe('succeeded')

    const genMessages = store
      .listAllEvents(run.id)
      .filter((e) => e.type === 'agent.message' && e.stageId === 'generate:web')
    expect(
      genMessages.some(
        (e) => e.type === 'agent.message' && e.text.includes('Use native navigation bars'),
      ),
    ).toBe(true)

    const readme = store.listArtifacts(run.id).find((a) => a.kind === 'port-readme')
    expect(readme).toBeDefined()
    const abs = join(run.runDir, readme!.relPath)
    expect(existsSync(abs)).toBe(true)
    expect(readFileSync(abs, 'utf8')).toContain('Demo Port Report')
  })

  it('reconciles orphaned running runs on startup and lets them resume even at maxAttempts', async () => {
    const store = new SqliteRunStore(':memory:')
    const bus = new RunEventBus(store)
    const dataDir = mkdtempSync(join(tmpdir(), 'mpf-reconcile-'))
    const orch = new Orchestrator({
      store,
      bus,
      config: MpfConfig.parse({}),
      registry: fakeRegistry(0.02),
      dataDir,
    })
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    // Simulate a previous daemon that stopped mid-stage on its last attempt.
    store.updateRun({ ...run, status: 'running' })
    const ingest = store.getStage(run.id, 'ingest')!
    store.upsertStage({ ...ingest, status: 'running', attempt: ingest.maxAttempts })
    expect(orch.isActive(run.id)).toBe(false)

    const reconciled = await orch.reconcileInterrupted()
    expect(reconciled).toEqual([run.id])
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(store.getStage(run.id, 'ingest')?.status).toBe('paused')

    const view = applyEvents(emptyView(), store.listAllEvents(run.id))
    expect(view.pauseReason).toContain('Interrupted when the server stopped')

    await orch.resume(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(orch.isActive(run.id)).toBe(false)
  })
  it('parks a run that has nothing runnable as paused, and Resume picks the stuck stages up', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    // A stage parked by a pause while the run itself says running: nothing is ready, nothing runs.
    const ingest = store.getStage(run.id, 'ingest')!
    store.upsertStage({ ...ingest, status: 'paused', attempt: 1 })
    store.updateRun({ ...store.getRun(run.id)!, status: 'running' })

    await orch.start(run.id)
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(orch.isActive(run.id)).toBe(false)
    const view = applyEvents(emptyView(), store.listAllEvents(run.id))
    expect(view.pauseReason).toMatch(/no step could run \(ingest \(paused\)/)

    await orch.resume(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
  })

  it('continues parked stages when a waiting decision is answered', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { coreMode: 'never' },
    })
    await orch.start(run.id)
    expect(store.getStage(run.id, 'plan')?.status).toBe('waiting_human')
    // A pause that landed while another stage was in flight leaves that stage parked.
    const report = store.getStage(run.id, 'report')!
    const generate = store.getStage(run.id, 'generate:web')!
    store.upsertStage({ ...generate, status: 'paused', attempt: 1, dependsOn: [] })
    expect(report.status).toBe('pending')

    await orch.answer(run.id, 'plan', 'approve')
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'generate:web')?.status).toBe('succeeded')
  })

  it('refuses to pause, cancel, or resume a finished run, and to resume one at its budget', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    await orch.start(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(() => orch.pause(run.id)).toThrow(/already finished/)
    expect(() => orch.cancel(run.id)).toThrow(/already finished/)
    expect(() => orch.resume(run.id)).toThrow(/already finished; re-run a stage/)
    expect(store.getRun(run.id)?.status).toBe('succeeded')

    const capped = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never', budgetUsd: 5 },
    })
    orch.pause(capped.id, 'budget exhausted')
    store.updateRun({ ...store.getRun(capped.id)!, costUsd: 5 })
    expect(() => orch.resume(capped.id)).toThrow(
      /spent its budget \(\$5\.00 of \$5\.00\); add budget/,
    )
    expect(store.getRun(capped.id)?.status).toBe('paused')
    await orch.resume(capped.id, { addUsd: 10 })
    expect(store.getRun(capped.id)?.options.budgetUsd).toBe(15)
    expect(store.getRun(capped.id)?.status).toBe('succeeded')
  })

  it('says who holds a run that another live process is driving', async () => {
    const store = new SqliteRunStore(':memory:')
    const bus = new RunEventBus(store)
    const dataDir = mkdtempSync(join(tmpdir(), 'mpf-held-'))
    const orch = new Orchestrator({
      store,
      bus,
      config: MpfConfig.parse({}),
      registry: fakeRegistry(0.02),
      dataDir,
    })
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    mkdirSync(join(dataDir, 'locks'), { recursive: true })
    writeFileSync(
      join(dataDir, 'locks', `run-${run.id}.lock`),
      JSON.stringify({ pid: process.ppid, since: new Date().toISOString(), lane: `run-${run.id}` }),
    )
    await expect(orch.resume(run.id)).rejects.toThrow(
      new RegExp(`already being driven by another process \\(held by pid ${process.ppid}`),
    )
    expect(orch.isActive(run.id)).toBe(false)
  })

  it('pauses the runs it is driving on shutdown, with the reason, and they resume', async () => {
    const { store, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    void orch.start(run.id)
    await new Promise((r) => setTimeout(r, 15))
    expect(orch.isActive(run.id)).toBe(true)
    expect(await orch.shutdown()).toEqual([run.id])
    expect(orch.isActive(run.id)).toBe(false)
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(store.listStages(run.id).some((s) => s.status === 'running')).toBe(false)
    const view = applyEvents(emptyView(), store.listAllEvents(run.id))
    expect(view.pauseReason).toContain('Interrupted when the server stopped')
    await orch.resume(run.id)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
  })

  it("reports a stage's spend as it is charged, not only when the stage ends", async () => {
    const { store, events, orch } = make()
    const run = orch.createRun({
      source: { locator: './fixture' },
      targets: ['web'],
      options: { checkpoints: { planApproval: false }, coreMode: 'never' },
    })
    await orch.start(run.id)
    const view = applyEvents(emptyView(), store.listAllEvents(run.id))
    const stageTotal = view.stages.reduce((sum, s) => sum + s.costUsd, 0)
    expect(stageTotal).toBeCloseTo(store.getRun(run.id)!.costUsd, 6)
    expect(view.run?.costUsd).toBeCloseTo(store.getRun(run.id)!.costUsd, 6)
    expect(events.some((e) => e.type === 'cost.update')).toBe(true)
  })
})
