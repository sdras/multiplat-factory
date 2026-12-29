import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MpfConfig, RunEventBus, SqliteRunStore, type Event } from '@mpf/core'
import type { StageRunner, StageRunnerRegistry } from '@mpf/harness'
import { Orchestrator } from '../src/runner.ts'

function setup(registry: StageRunnerRegistry, budgetUsd = 30) {
  const store = new SqliteRunStore(':memory:')
  const bus = new RunEventBus(store)
  const events: Event[] = []
  bus.subscribeAll((e) => events.push(e))
  const orch = new Orchestrator({
    store,
    bus,
    config: MpfConfig.parse({}),
    registry,
    dataDir: mkdtempSync(join(tmpdir(), 'mpf-cost-')),
  })
  const run = orch.createRun({
    source: { locator: '.' },
    targets: ['web'],
    options: {
      coreMode: 'never',
      budgetUsd,
      checkpoints: { planApproval: false, beforeFixLoop: false },
    },
  })
  return { store, orch, run, events }
}

const costUpdates = (events: Event[]) =>
  events
    .filter((e): e is Extract<Event, { type: 'cost.update' }> => e.type === 'cost.update')
    .map((e) => [e.stageCostUsd, e.runCostUsd])

describe('artifacts', () => {
  it('registers a bundle directory without hashing it', async () => {
    const ingest: StageRunner = {
      async run(ctx) {
        const dir = join(ctx.run.runDir, 'workspace/ios/Counter.app')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'Info.plist'), 'plist')
        writeFileSync(join(dir, 'binary'), 'bin!')
        const a = ctx.addArtifact({ kind: 'ios-app', relPath: 'workspace/ios/Counter.app' })
        return {
          status: 'succeeded',
          result: { mime: a.mime, bytes: a.bytes, sha: a.sha256 ?? null },
        }
      },
    }
    const { store, orch, run } = setup({ ingest })
    await orch.start(run.id)
    expect(store.getStage(run.id, 'ingest')?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'ingest')?.result).toEqual({
      mime: 'inode/directory',
      bytes: 9,
      sha: null,
    })
  })
})

describe('cost accounting', () => {
  it('charges as a stage goes and does not double count the outcome total', async () => {
    const ingest: StageRunner = {
      async run(ctx) {
        ctx.chargeCost(2)
        ctx.chargeCost(0.5)
        return { status: 'succeeded', costUsd: 2.5 }
      },
    }
    const { store, orch, run, events } = setup({ ingest })
    await orch.start(run.id)
    expect(store.getStage(run.id, 'ingest')?.costUsd).toBeCloseTo(2.5)
    expect(store.getRun(run.id)?.costUsd).toBeCloseTo(2.5)
    expect(costUpdates(events)).toEqual([
      [2, 2],
      [0.5, 2.5],
    ])
  })

  it('keeps what was charged when the stage then fails, and adds only the excess an outcome reports', async () => {
    const ingest: StageRunner = {
      async run(ctx) {
        ctx.chargeCost(1.5)
        return {
          status: 'failed',
          retryable: false,
          costUsd: 2,
          error: { class: 'llm-error', message: 'boom', diagnostics: [] },
        }
      },
    }
    const { store, orch, run } = setup({ ingest })
    await orch.start(run.id)
    expect(store.getStage(run.id, 'ingest')?.status).toBe('blocked')
    expect(store.getStage(run.id, 'ingest')?.costUsd).toBeCloseTo(2)
    expect(store.getRun(run.id)?.costUsd).toBeCloseTo(2)
  })

  it("pauses the run the moment a charge reaches the budget, keeping the paying stage's work", async () => {
    let afterCharge: string | undefined
    const ingest: StageRunner = {
      async run(ctx) {
        ctx.chargeCost(5)
        afterCharge = ctx.signal.aborted ? 'aborted' : 'live'
        return { status: 'succeeded', costUsd: 5 }
      },
    }
    const { store, orch, run } = setup({ ingest }, 4)
    await orch.start(run.id)
    // The stage that paid is not aborted: its work is done and kept, so a top-up does not buy it
    // twice. Nothing else starts until budget is added.
    expect(afterCharge).toBe('live')
    expect(store.getStage(run.id, 'ingest')?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'ingest')?.costUsd).toBeCloseTo(5)
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(store.getRun(run.id)?.costUsd).toBeCloseTo(5)
    expect(
      store.listStages(run.id).filter((s) => s.id !== 'ingest' && s.status !== 'pending'),
    ).toEqual([])
    expect(() => orch.resume(run.id)).toThrow(/add budget to resume/)
  })

  it('pauses instead of blocking when a stage hits budget-exhausted, and finishes after adding budget', async () => {
    let calls = 0
    const okStage: StageRunner = {
      async run() {
        return { status: 'succeeded' }
      },
    }
    const generate: StageRunner = {
      async run(ctx) {
        calls++
        if (calls === 1) {
          ctx.chargeCost(10)
          return {
            status: 'failed',
            retryable: false,
            costUsd: 10,
            error: {
              class: 'budget-exhausted',
              message: 'hit worker maximum budget',
              diagnostics: [],
            },
          }
        }
        return { status: 'succeeded', costUsd: 2 }
      },
    }
    const registry: StageRunnerRegistry = {
      ingest: okStage,
      inventory: okStage,
      spec: okStage,
      behaviors: okStage,
      observe: okStage,
      plan: okStage,
      generate,
      build: okStage,
      test: okStage,
      critique: okStage,
      fix: okStage,
      report: okStage,
    }
    const { store, orch, run } = setup(registry, 30)
    await orch.start(run.id)
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(store.getStage(run.id, 'generate:web')?.status).toBe('paused')
    expect(store.getStage(run.id, 'build:web')?.status).toBe('pending')

    await orch.resume(run.id, { addUsd: 30 })
    expect(store.getRun(run.id)?.options.budgetUsd).toBe(60)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'generate:web')?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'report')?.status).toBe('succeeded')
  })

  it('unblocks an already-failed run whose stage was blocked on budget-exhausted', async () => {
    const okStage: StageRunner = {
      async run() {
        return { status: 'succeeded' }
      },
    }
    const registry: StageRunnerRegistry = {
      ingest: okStage,
      inventory: okStage,
      spec: okStage,
      behaviors: okStage,
      observe: okStage,
      plan: okStage,
      generate: okStage,
      build: okStage,
      test: okStage,
      critique: okStage,
      fix: okStage,
      report: okStage,
    }
    const { store, orch, run } = setup(registry, 30)
    const now = new Date().toISOString()
    for (const s of store.listStages(run.id)) {
      if (['ingest', 'inventory', 'spec', 'behaviors', 'observe', 'plan'].includes(s.id)) {
        store.upsertStage({ ...s, status: 'succeeded', startedAt: now, endedAt: now })
      } else if (s.id === 'generate:web') {
        store.upsertStage({
          ...s,
          status: 'blocked',
          attempt: 1,
          startedAt: now,
          endedAt: now,
          error: { class: 'budget-exhausted', message: 'exceeded max budget', diagnostics: [] },
        })
      } else if (s.id === 'report') {
        store.upsertStage({ ...s, status: 'succeeded', startedAt: now, endedAt: now })
      } else {
        store.upsertStage({
          ...s,
          status: 'skipped',
          endedAt: now,
          skipReason: 'unreachable: generate:web did not complete',
        })
      }
    }
    store.updateRun({ ...run, status: 'failed', costUsd: 29.5, summary: 'web: blocked' })

    await orch.resume(run.id, { addUsd: 25 })
    expect(store.getRun(run.id)?.options.budgetUsd).toBe(55)
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'generate:web')?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'build:web')?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'report')?.status).toBe('succeeded')
  })

  it('records what an interrupted worker spent after its stage was paused', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const ingest: StageRunner = {
      async run(ctx) {
        await gate
        // The worker was aborted by the pause; its bill arrives all the same.
        ctx.chargeCost(3)
        return {
          status: 'failed',
          error: { class: 'internal', message: 'aborted', diagnostics: [] },
        }
      },
    }
    const { store, orch, run } = setup({ ingest }, 30)
    const done = orch.start(run.id)
    await new Promise((r) => setTimeout(r, 10))
    orch.pause(run.id)
    release()
    await done
    expect(store.getRun(run.id)?.status).toBe('paused')
    expect(store.getStage(run.id, 'ingest')?.status).toBe('paused')
    expect(store.getStage(run.id, 'ingest')?.costUsd).toBeCloseTo(3)
    expect(store.getRun(run.id)?.costUsd).toBeCloseTo(3)
  })
})
