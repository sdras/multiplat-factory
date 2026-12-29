import { reviewRoutes } from './review.ts'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { join } from 'pathe'
import { serveStatic } from '@hono/node-server/serve-static'
import {
  CreateRunInput,
  STAGE_CATALOG,
  type MpfConfig,
  type RunEventBus,
  type RunStore,
  type ToolchainReport,
} from '@mpf/core'
import type { Orchestrator } from '@mpf/orchestrator'
import { z } from 'zod'

export interface AppDeps {
  orchestrator: Orchestrator
  store: RunStore
  bus: RunEventBus
  config: MpfConfig
  doctor: () => Promise<ToolchainReport>
  /** Whether non-fake runs can execute in this build. */
  realPipeline: boolean
  /** Stage kinds the real pipeline can run in this build. */
  availableStages: string[]
  /** Directory of the built dashboard (index.html + assets), if available. */
  dashboardDir?: string
  version: string
}

const Answer = z.object({ choice: z.string().min(1), note: z.string().optional() })
const Instruct = z.object({ text: z.string().min(1) })
const ResumeBody = z.object({
  budgetUsd: z.number().positive().max(500).optional(),
  addUsd: z.number().positive().max(500).optional(),
})
const BudgetBody = z
  .object({
    budgetUsd: z.number().positive().max(500).optional(),
    addUsd: z.number().positive().max(500).optional(),
    resume: z.boolean().optional(),
  })
  .refine((d) => d.budgetUsd !== undefined || d.addUsd !== undefined, {
    message: 'provide budgetUsd or addUsd',
  })

/** How long a control request waits to learn that the run could not be picked up at all. */
const EARLY_FAILURE_MS = 150

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()
  const api = new Hono()

  const runBackground = (runId: string, label: string, work: Promise<void>) => {
    void work.catch((err) => {
      deps.bus.emit(runId, undefined, {
        type: 'log',
        level: 'error',
        message: `${label}: ${(err as Error).message}`,
      })
    })
  }

  /**
   * Start work that outlives the request, but hold the answer for a moment: a run that cannot be
   * driven at all (another process holds it, the store refuses) fails within milliseconds, and
   * the caller should hear that as an error instead of an `ok` followed by nothing happening.
   */
  const launch = async (runId: string, label: string, work: Promise<void>): Promise<void> => {
    let failed: Error | undefined
    let settledEarly = false
    const watched = work.then(
      () => {},
      (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err))
        if (!settledEarly) failed = error
        else
          deps.bus.emit(runId, undefined, {
            type: 'log',
            level: 'error',
            message: `${label}: ${error.message}`,
          })
      },
    )
    await Promise.race([watched, new Promise((r) => setTimeout(r, EARLY_FAILURE_MS))])
    settledEarly = true
    if (failed) throw failed
  }

  api.use('*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('origin')
      const host = c.req.header('host') ?? new URL(c.req.url).host
      if (origin) {
        let originHost: string
        try {
          originHost = new URL(origin).host
        } catch {
          return c.json({ error: 'Invalid request origin.' }, 403)
        }
        if (originHost !== host)
          return c.json({ error: 'Use the dashboard on this server to make changes.' }, 403)
      }
      if (!c.req.header('content-type')?.includes('application/json'))
        return c.json({ error: 'Send JSON input.' }, 415)
    }
    await next()
  })

  let doctorCache: { at: number; report: ToolchainReport } | undefined
  const doctor = async (force = false) => {
    if (!force && doctorCache && Date.now() - doctorCache.at < 60_000) return doctorCache.report
    const report = await deps.doctor()
    doctorCache = { at: Date.now(), report }
    return report
  }

  api.get('/health', (c) =>
    c.json({
      ok: true,
      version: deps.version,
      realPipeline: deps.realPipeline,
      availableStages: deps.availableStages,
      pid: process.pid,
    }),
  )

  api.get('/runs/:id/artifacts/:aid/content', (c) => {
    const run = deps.store.getRun(c.req.param('id'))
    if (!run) return c.json({ error: 'not found' }, 404)
    const artifact = deps.store.listArtifacts(run.id).find((a) => a.id === c.req.param('aid'))
    if (!artifact) return c.json({ error: 'artifact not found' }, 404)
    const abs = join(run.runDir, artifact.relPath)
    if (!existsSync(abs)) return c.json({ error: 'artifact file missing on disk' }, 410)
    const realRunDir = realpathSync(run.runDir)
    const realAbs = realpathSync(abs)
    if (realAbs !== realRunDir && !realAbs.startsWith(`${realRunDir}${sep}`)) {
      return c.json({ error: 'artifact path escapes run directory' }, 403)
    }
    if (statSync(realAbs).isDirectory()) {
      return c.json({ error: 'artifact is a directory', path: abs }, 400)
    }
    return c.body(readFileSync(realAbs), 200, {
      'content-type': artifact.mime,
      'cache-control': 'private, max-age=60',
    })
  })

  api.get('/doctor', async (c) => c.json(await doctor(c.req.query('refresh') === '1')))

  api.get('/stages/catalog', (c) => c.json(STAGE_CATALOG))

  api.get('/runs', (c) => {
    const limit = Number(c.req.query('limit') ?? 100)
    const runs = deps.store.listRuns(Number.isInteger(limit) && limit > 0 ? limit : 100)
    if (c.req.query('include') === 'stages') {
      const stages = Object.fromEntries(runs.map((r) => [r.id, deps.store.listStages(r.id)]))
      const activeIds = runs.filter((r) => deps.orchestrator.isActive(r.id)).map((r) => r.id)
      return c.json({ runs, stages, activeIds })
    }
    return c.json(runs)
  })

  api.post('/runs', async (c) => {
    const parsed = CreateRunInput.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success)
      return c.json({ error: 'invalid run input', issues: parsed.error.issues }, 400)
    const fake = parsed.data.options?.fake ?? false
    if (!fake && !deps.realPipeline) {
      return c.json(
        {
          error:
            'The real pipeline is not available in this build yet. Start a fake run to exercise the dashboard.',
        },
        501,
      )
    }
    let run
    try {
      run = deps.orchestrator.createRun(parsed.data)
    } catch (err) {
      // A configuration the run cannot start with (a provider with no model for a role, …).
      return c.json({ error: (err as Error).message }, 400)
    }
    runBackground(run.id, 'scheduler crashed', deps.orchestrator.start(run.id))
    return c.json(run, 201)
  })

  api.get('/runs/:id', (c) => {
    const run = deps.store.getRun(c.req.param('id'))
    if (!run) return c.json({ error: 'not found' }, 404)
    return c.json({
      run,
      stages: deps.store.listStages(run.id),
      artifacts: deps.store.listArtifacts(run.id),
      active: deps.orchestrator.isActive(run.id),
    })
  })

  api.get('/runs/:id/events', (c) => {
    const id = c.req.param('id')
    if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
    // On EventSource reconnect the browser sends Last-Event-ID while keeping ?after=-1 in the URL;
    // prefer Last-Event-ID so reconnects resume where they left off instead of replaying from 0.
    const lastEventId = c.req.header('Last-Event-ID')
    const after = Number(lastEventId ?? c.req.query('after') ?? -1)
    return streamSSE(c, async (stream) => {
      let lastSeq = Number.isFinite(after) ? after : -1
      const send = async (e: { seq: number; type: string }) => {
        if (e.seq <= lastSeq) return
        lastSeq = e.seq
        await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) })
      }
      // Subscribe before reading the log and hold live events until the replay is out, so nothing
      // emitted in between is lost and nothing arrives ahead of the history it follows.
      let replaying = true
      const held: { seq: number; type: string }[] = []
      let chain = Promise.resolve()
      const unsubscribe = deps.bus.subscribe(id, (e) => {
        if (replaying) held.push(e)
        else chain = chain.then(() => send(e)).catch(() => {})
      })
      const state = () => ({ ts: Date.now(), active: deps.orchestrator.isActive(id), lastSeq })
      let ping: ReturnType<typeof setInterval> | undefined
      try {
        // A long run has more events than one page; replay all of them before streaming live ones.
        for (const e of deps.store.listAllEvents(id, lastSeq)) await send(e)
        for (const e of held) await send(e)
        replaying = false
        held.length = 0
        // `ready` marks the end of the history: a client holds its view back until here instead
        // of rendering every past state of the run on the way to the current one.
        await stream.writeSSE({ event: 'ready', data: JSON.stringify(state()) })
        ping = setInterval(() => {
          chain = chain
            .then(() => stream.writeSSE({ event: 'ping', data: JSON.stringify(state()) }))
            .catch(() => {})
        }, 15_000)
        await new Promise<void>((resolve) => {
          stream.onAbort(() => resolve())
        })
      } finally {
        clearInterval(ping)
        unsubscribe()
      }
    })
  })

  /** What a control request answers with: the run as it is now and whether this process drives it. */
  const controlled = (id: string) => ({
    ok: true,
    run: deps.store.getRun(id),
    active: deps.orchestrator.isActive(id),
  })

  const control = (action: 'pause' | 'resume' | 'cancel') =>
    api.post(`/runs/:id/${action}`, async (c) => {
      const id = c.req.param('id')
      if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
      let resumeOpts: { budgetUsd?: number; addUsd?: number } | undefined
      if (action === 'resume') {
        const raw = await c.req.json().catch(() => ({}))
        const parsed = ResumeBody.safeParse(raw ?? {})
        if (!parsed.success)
          return c.json({ error: 'budget must be greater than $0 and at most $500' }, 400)
        resumeOpts = parsed.data
      }
      try {
        if (action === 'pause') deps.orchestrator.pause(id)
        else if (action === 'cancel') deps.orchestrator.cancel(id)
        else await launch(id, 'resume failed', deps.orchestrator.resume(id, resumeOpts))
        return c.json(controlled(id))
      } catch (err) {
        return c.json({ error: (err as Error).message }, 409)
      }
    })
  control('pause')
  control('resume')
  control('cancel')

  api.post('/runs/:id/budget', async (c) => {
    const id = c.req.param('id')
    if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
    const parsed = BudgetBody.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success)
      return c.json({ error: 'budget must be greater than $0 and at most $500' }, 400)
    let run
    try {
      run = deps.orchestrator.setBudget(id, {
        budgetUsd: parsed.data.budgetUsd,
        addUsd: parsed.data.addUsd,
      })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400)
    }
    const stages = deps.store.listStages(id)
    // "Add and resume" continues anything the top-up can unblock: a paused run, a stage that
    // stopped at the old cap, or a run left without a driver.
    const canResumeAfterBudget =
      run.status === 'paused' ||
      stages.some((s) => s.status === 'blocked' && s.error?.class === 'budget-exhausted') ||
      ((run.status === 'running' || run.status === 'queued') && !deps.orchestrator.isActive(id))
    if (parsed.data.resume && canResumeAfterBudget) {
      try {
        await launch(id, 'resume failed', deps.orchestrator.resume(id))
      } catch (err) {
        // The budget did go up; say so along with why the run did not continue.
        return c.json(
          { error: `Budget raised, but the run did not resume: ${(err as Error).message}` },
          409,
        )
      }
    }
    return c.json(controlled(id))
  })

  api.post('/runs/:id/stages/:sid/answer', async (c) => {
    const id = c.req.param('id')
    if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
    const parsed = Answer.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: 'choice required' }, 400)
    try {
      await launch(
        id,
        'answer failed',
        deps.orchestrator.answer(id, c.req.param('sid'), parsed.data.choice, parsed.data.note),
      )
      return c.json(controlled(id))
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409)
    }
  })

  api.post('/runs/:id/stages/:sid/instruct', async (c) => {
    const id = c.req.param('id')
    if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
    const parsed = Instruct.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: 'text required' }, 400)
    try {
      deps.orchestrator.instruct(id, c.req.param('sid'), parsed.data.text)
      return c.json({ ok: true })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404)
    }
  })

  api.post('/runs/:id/stages/:sid/rerun', async (c) => {
    const id = c.req.param('id')
    if (!deps.store.getRun(id)) return c.json({ error: 'not found' }, 404)
    try {
      await launch(id, 'rerun failed', deps.orchestrator.rerun(id, c.req.param('sid')))
      return c.json(controlled(id))
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409)
    }
  })

  // Anything a route did not expect still answers in JSON, so clients can show the message.
  api.onError((err, c) => c.json({ error: err.message || 'internal error' }, 500))

  api.route('/', reviewRoutes(deps))
  api.all('*', (c) => c.json({ error: 'not found' }, 404))
  app.route('/api/v1', api)

  if (deps.dashboardDir && existsSync(join(deps.dashboardDir, 'index.html'))) {
    const dir = deps.dashboardDir
    app.use('/*', serveStatic({ root: dir }))
    // Read per request so a rebuilt dashboard shows up without restarting the daemon.
    app.get('*', (c) => c.html(readFileSync(join(dir, 'index.html'), 'utf8')))
  } else {
    app.get('/', (c) =>
      c.text(
        'multiplat-factory server is running. The dashboard is not built in this location; run `pnpm dev` for the live dashboard on :4311 or build it with `pnpm --filter @mpf/dashboard build`.',
      ),
    )
  }

  return app
}
