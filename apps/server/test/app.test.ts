import { describe, expect, it } from 'vitest'
import { MpfConfig, RunEventBus, SqliteRunStore, newId } from '@mpf/core'
import { Orchestrator, fakeRegistry } from '@mpf/orchestrator'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.ts'
import { daemonInfoPath, readDaemonInfo, startDaemon } from '../src/daemon.ts'

function makeApp() {
  const store = new SqliteRunStore(':memory:')
  const bus = new RunEventBus(store)
  const config = MpfConfig.parse({})
  const orchestrator = new Orchestrator({
    store,
    bus,
    config,
    registry: fakeRegistry(0.02),
    dataDir: mkdtempSync(join(tmpdir(), 'mpf-app-')),
  })
  const app = createApp({
    orchestrator,
    store,
    bus,
    config,
    doctor: async () => ({
      generatedAt: 'x',
      host: { os: 'test', arch: 'x', node: 'x' },
      checks: [],
      availableTargets: ['web'],
      llmBackend: 'none',
    }),
    realPipeline: false,
    availableStages: [],
    version: 'test',
  })
  return { app, store, orchestrator }
}

describe('server API', () => {
  it('reports health and refuses real runs when no real pipeline exists', async () => {
    const { app } = makeApp()
    const health = await app.request('/api/v1/health')
    expect(health.status).toBe(200)
    expect(((await health.json()) as { realPipeline: boolean }).realPipeline).toBe(false)

    const res = await app.request('/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: { locator: './x' }, targets: ['web'] }),
    })
    expect(res.status).toBe(501)
  })

  it('settles a run whose --until stage is the last one instead of pausing it', async () => {
    const { app, store } = makeApp()
    const created = await app.request('/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: { locator: './x' },
        targets: ['web'],
        options: {
          fake: true,
          coreMode: 'never',
          until: 'report',
          checkpoints: { planApproval: false, beforeFixLoop: false },
        },
      }),
    })
    expect(created.status).toBe(201)
    const run = (await created.json()) as { id: string }
    const settled = new Set(['succeeded', 'partial', 'failed', 'paused', 'cancelled'])
    for (let i = 0; i < 1000 && !settled.has(store.getRun(run.id)?.status ?? ''); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(store.getRun(run.id)?.status).toBe('succeeded')
    expect(store.getStage(run.id, 'report')?.status).toBe('succeeded')
  }, 30_000)

  it('creates a fake run, streams its events over SSE, and answers the plan checkpoint', async () => {
    const { app, store } = makeApp()
    const created = await app.request('/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: { locator: './x' },
        targets: ['web'],
        options: { fake: true, coreMode: 'never' },
      }),
    })
    expect(created.status).toBe(201)
    const run = (await created.json()) as { id: string }

    // wait until the plan checkpoint is reached
    for (let i = 0; i < 200 && store.getRun(run.id)?.status !== 'waiting_human'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(store.getRun(run.id)?.status).toBe('waiting_human')

    const detail = (await (await app.request(`/api/v1/runs/${run.id}`)).json()) as {
      stages: { id: string; status: string }[]
    }
    expect(detail.stages.find((s) => s.id === 'plan')?.status).toBe('waiting_human')

    const answered = await app.request(`/api/v1/runs/${run.id}/stages/plan/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choice: 'approve' }),
    })
    expect(answered.status).toBe(200)
    for (let i = 0; i < 400 && store.getRun(run.id)?.status !== 'succeeded'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(store.getRun(run.id)?.status).toBe('succeeded')

    // SSE replay from the start begins with the first run.status event
    const sse = await app.request(`/api/v1/runs/${run.id}/events?after=-1`)
    expect(sse.status).toBe(200)
    expect(sse.headers.get('content-type')).toContain('text/event-stream')
    const text = await readSome(sse, 300)
    expect(text).toContain('event: run.status')
    expect(text).toContain('id: 0')

    // Reconnect with Last-Event-ID resumes past earlier events even when ?after=-1 is in the URL
    const all = store.listAllEvents(run.id)
    const lastSeq = all.at(-1)!.seq
    const resumed = await app.request(`/api/v1/runs/${run.id}/events?after=-1`, {
      headers: { 'Last-Event-ID': String(lastSeq - 1) },
    })
    const resumedText = await readSome(resumed, 250)
    expect(resumedText).toContain(`id: ${lastSeq}`)
    expect(resumedText).not.toContain('id: 0\n')
  })

  it('ends the replay with a ready event and says so when a run cannot be resumed', async () => {
    const store = new SqliteRunStore(':memory:')
    const bus = new RunEventBus(store)
    const config = MpfConfig.parse({})
    const dataDir = mkdtempSync(join(tmpdir(), 'mpf-app-'))
    const orchestrator = new Orchestrator({
      store,
      bus,
      config,
      registry: fakeRegistry(0.02),
      dataDir,
    })
    const app = createApp({
      orchestrator,
      store,
      bus,
      config,
      doctor: async () => {
        throw new Error('unused')
      },
      realPipeline: false,
      availableStages: [],
      version: 'test',
    })
    const run = orchestrator.createRun({
      source: { locator: './x' },
      targets: ['web'],
      options: { fake: true, coreMode: 'never', checkpoints: { planApproval: false } },
    })
    const post = (path: string, body: unknown = {}) =>
      app.request(`/api/v1/runs/${run.id}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    // The history comes first, then `ready` with the last sequence number and the driver state.
    const sse = await readSome(
      await app.request(`/api/v1/runs/${run.id}/events?after=-1`),
      500,
      '"lastSeq"',
    )
    const lastSeq = store.listAllEvents(run.id).at(-1)!.seq
    expect(sse.indexOf('event: ready')).toBeGreaterThan(sse.lastIndexOf('event: stage.status'))
    expect(sse).toContain(`"active":false,"lastSeq":${lastSeq}`)

    // Another live process holds the run: Resume is an error the caller can show, not an `ok`.
    mkdirSync(join(dataDir, 'locks'), { recursive: true })
    const lock = join(dataDir, 'locks', `run-${run.id}.lock`)
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.ppid, since: new Date().toISOString(), lane: 'run' }),
    )
    const held = await post('/resume')
    expect(held.status).toBe(409)
    expect(((await held.json()) as { error: string }).error).toContain(
      'already being driven by another process',
    )
    rmSync(lock)

    const resumed = await post('/resume')
    expect(resumed.status).toBe(200)
    expect(typeof ((await resumed.json()) as { active: boolean }).active).toBe('boolean')
    for (let i = 0; i < 400 && store.getRun(run.id)?.status !== 'succeeded'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(store.getRun(run.id)?.status).toBe('succeeded')

    // A finished run has nothing to pause, resume, or cancel; it stays finished.
    for (const path of ['/pause', '/resume', '/cancel']) {
      const res = await post(path)
      expect(res.status).toBe(409)
      expect(((await res.json()) as { error: string }).error).toContain('already finished')
    }
    expect(store.getRun(run.id)?.status).toBe('succeeded')
  })

  it('enforces Origin and JSON Content-Type on core mutations and returns 404 JSON on unknown API routes', async () => {
    const { app } = makeApp()
    const crossOrigin = await app.request('http://127.0.0.1:4310/api/v1/runs', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: { locator: './x' }, targets: ['web'] }),
    })
    expect(crossOrigin.status).toBe(403)

    const badOrigin = await app.request('http://127.0.0.1:4310/api/v1/runs', {
      method: 'POST',
      headers: {
        origin: 'not a valid url',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: { locator: './x' }, targets: ['web'] }),
    })
    expect(badOrigin.status).toBe(403)

    const wrongType = await app.request('http://127.0.0.1:4310/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ source: { locator: './x' }, targets: ['web'] }),
    })
    expect(wrongType.status).toBe(415)

    const sameOrigin = await app.request('http://localhost:4311/api/v1/runs', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:4311',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        source: { locator: './x' },
        targets: ['web'],
        options: { fake: true },
      }),
    })
    expect(sameOrigin.status).toBe(201)

    const missing = await app.request('/api/v1/does-not-exist')
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toContain('application/json')
  })

  it('rejects unknown stage ids on rerun/instruct and returns 400 for directory artifacts', async () => {
    const { app, store, orchestrator } = makeApp()
    const run = orchestrator.createRun({
      source: { locator: './x' },
      targets: ['web'],
      options: { fake: true, coreMode: 'never' },
    })
    const distDir = join(run.runDir, 'workspace', 'web', 'dist')
    mkdirSync(distDir, { recursive: true })
    const artId = newId()
    store.addArtifact({
      id: artId,
      runId: run.id,
      stageId: 'build:web',
      kind: 'web-dist',
      relPath: 'workspace/web/dist',
      mime: 'inode/directory',
      createdAt: run.createdAt,
      meta: { target: 'web' },
    })

    const dirRes = await app.request(`/api/v1/runs/${run.id}/artifacts/${artId}/content`)
    expect(dirRes.status).toBe(400)

    const rerunBad = await app.request(`/api/v1/runs/${run.id}/stages/no-such-stage/rerun`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    expect(rerunBad.status).toBe(409)

    const instructBad = await app.request(`/api/v1/runs/${run.id}/stages/no-such-stage/instruct`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(instructBad.status).toBe(404)
  })

  it('supports raising budget up to $500 via /budget and /resume', async () => {
    const { app, store, orchestrator } = makeApp()
    const run = orchestrator.createRun({
      source: { locator: './x' },
      targets: ['web'],
      options: {
        fake: true,
        coreMode: 'never',
        budgetUsd: 30,
        checkpoints: { planApproval: false, beforeFixLoop: false },
      },
    })
    orchestrator.pause(run.id, 'budget cap reached')
    expect(store.getRun(run.id)?.status).toBe('paused')

    const tooHigh = await app.request(`/api/v1/runs/${run.id}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ budgetUsd: 501 }),
    })
    expect(tooHigh.status).toBe(400)

    const raised = await app.request(`/api/v1/runs/${run.id}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ addUsd: 30 }),
    })
    expect(raised.status).toBe(200)
    expect(store.getRun(run.id)?.options.budgetUsd).toBe(60)
    expect(store.getRun(run.id)?.status).toBe('paused')

    const resumed = await app.request(`/api/v1/runs/${run.id}/budget`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ addUsd: 40, resume: true }),
    })
    expect(resumed.status).toBe(200)
    expect(store.getRun(run.id)?.options.budgetUsd).toBe(100)
    for (let i = 0; i < 400 && store.getRun(run.id)?.status !== 'succeeded'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(store.getRun(run.id)?.status).toBe('succeeded')

    const overview = (await (await app.request('/api/v1/runs?include=stages')).json()) as {
      runs: { id: string }[]
      stages: Record<string, { id: string }[]>
      activeIds: string[]
    }
    expect(overview.runs.some((r) => r.id === run.id)).toBe(true)
    expect(overview.stages[run.id]?.length).toBeGreaterThan(0)
    expect(overview.activeIds).toEqual([])

    const detail = (await (await app.request(`/api/v1/runs/${run.id}`)).json()) as {
      active: boolean
    }
    expect(detail.active).toBe(false)
  })

  it('keeps daemon.json isolated from embedded daemons and rejects EADDRINUSE cleanly', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mpf-daemon-test-'))
    const base = MpfConfig.parse({ dataDir })
    const cfg = { ...base, server: { ...base.server, host: '127.0.0.1', port: 0 } }
    const primary = await startDaemon({ config: cfg, dataDir, version: 'test' })
    try {
      const infoBefore = readDaemonInfo(dataDir)
      expect(infoBefore?.url).toBe(primary.url)
      expect(infoBefore?.pid).toBe(process.pid)

      // Embedded daemon with writeInfo: false must not clobber or unlink daemon.json
      const embedded = await startDaemon({
        config: cfg,
        dataDir,
        version: 'test',
        writeInfo: false,
      })
      expect(readDaemonInfo(dataDir)?.url).toBe(primary.url)
      await embedded.close()
      expect(existsSync(daemonInfoPath(dataDir))).toBe(true)
      expect(readDaemonInfo(dataDir)?.url).toBe(primary.url)

      // Binding the same port rejects cleanly instead of crashing the process
      const busyCfg = MpfConfig.parse({
        dataDir,
        server: { host: '127.0.0.1', port: primary.port },
      })
      await expect(
        startDaemon({ config: busyCfg, dataDir, version: 'test', writeInfo: false }),
      ).rejects.toThrow()

      // Closing a daemon whose PID no longer matches daemon.json leaves the newer file alone
      writeFileSync(
        daemonInfoPath(dataDir),
        JSON.stringify({ url: 'http://127.0.0.1:9999', pid: process.pid + 9999, startedAt: 'x' }),
      )
      await primary.close()
      expect(JSON.parse(readFileSync(daemonInfoPath(dataDir), 'utf8')).url).toBe(
        'http://127.0.0.1:9999',
      )
    } finally {
      await primary.close().catch(() => {})
    }
  })
})

async function readSome(res: Response, ms: number, until = 'event: run.status'): Promise<string> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((r) =>
        setTimeout(() => r({ done: true, value: undefined }), deadline - Date.now()),
      ),
    ])
    if (chunk.done) break
    text += decoder.decode(chunk.value)
    if (text.includes(until)) break
  }
  await reader.cancel().catch(() => {})
  return text
}
