import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Run, type Event, type RunStatus } from '@mpf/core'
import { followRun, loadView } from '../src/commands/shared.ts'

const RUN_ID = '01TESTRUN0000000000000000A'

function run(status: RunStatus, costUsd = 0): Run {
  return Run.parse({
    id: RUN_ID,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status,
    source: { locator: '/src' },
    targets: ['web'],
    options: { budgetUsd: 30 },
    runDir: '/runs/x',
    costUsd,
  })
}

let seq = 0
function statusEvent(status: RunStatus): Event {
  return {
    seq: seq++,
    runId: RUN_ID,
    ts: '2026-01-01T00:00:00.000Z',
    type: 'run.status',
    run: run(status),
  } as Event
}
function pauseEvent(reason: string): Event {
  return {
    seq: seq++,
    runId: RUN_ID,
    ts: '2026-01-01T00:00:00.000Z',
    type: 'control',
    action: 'pause',
    payload: { reason },
  } as Event
}

type Frame = Event | { marker: 'ready' | 'ping'; active?: boolean } | { wait: number } | 'end'

interface Script {
  /** What `GET /runs/:id` answers. */
  snapshot: { status: RunStatus; active?: boolean }
  frames: Frame[]
}

let server: Server | undefined
const open = new Set<ServerResponse>()

async function serve(script: Script): Promise<string> {
  server = createServer((req, res) => {
    if (req.url?.includes('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      open.add(res)
      void (async () => {
        for (const f of script.frames) {
          if (f === 'end') {
            res.end()
            return
          }
          if ('wait' in f) await new Promise((r) => setTimeout(r, f.wait))
          else if ('marker' in f)
            res.write(`event: ${f.marker}\ndata: ${JSON.stringify({ active: f.active })}\n\n`)
          else res.write(`id: ${f.seq}\nevent: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`)
        }
        // Otherwise the stream stays open, as a live daemon's does.
      })()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        run: run(script.snapshot.status),
        stages: [],
        artifacts: [],
        active: script.snapshot.active,
      }),
    )
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  seq = 0
  for (const res of open) res.destroy()
  open.clear()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
})

describe('followRun', () => {
  it('does not stop at a pause or a question the run already went past', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: true },
      frames: [
        statusEvent('queued'),
        statusEvent('running'),
        statusEvent('waiting_human'),
        statusEvent('running'),
        statusEvent('paused'),
        statusEvent('running'),
        { marker: 'ready', active: true },
        { wait: 50 },
        statusEvent('succeeded'),
      ],
    })
    const { view, lost, stalled } = await followRun(url, RUN_ID, { quiet: true })
    expect(view.run?.status).toBe('succeeded')
    expect(lost).toBe(false)
    expect(stalled).toBe(false)
  })

  it('takes the first heartbeat as the end of the history when no ready marker comes', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: true },
      frames: [
        statusEvent('running'),
        statusEvent('paused'),
        statusEvent('running'),
        { marker: 'ping', active: true },
        statusEvent('failed'),
      ],
    })
    const { view } = await followRun(url, RUN_ID, { quiet: true })
    expect(view.run?.status).toBe('failed')
  })

  it('returns at once for a run that is settled when the history ends', async () => {
    const url = await serve({
      snapshot: { status: 'waiting_human', active: false },
      frames: [statusEvent('running'), statusEvent('waiting_human'), { marker: 'ready' }],
    })
    const { view } = await followRun(url, RUN_ID, { quiet: true })
    expect(view.run?.status).toBe('waiting_human')
  })

  it('returns when nothing new follows `after` and the stored run is settled', async () => {
    // `mpf resume` on a run with nothing left to do: no event ever arrives on the stream.
    const url = await serve({
      snapshot: { status: 'failed', active: false },
      frames: [{ marker: 'ready', active: false }],
    })
    const { view } = await followRun(url, RUN_ID, { quiet: true, after: 41 })
    expect(view.run?.status).toBe('failed')
  })

  it('keeps reading briefly after a pause so the reason that follows it is known', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: true },
      frames: [
        statusEvent('running'),
        { marker: 'ready', active: true },
        statusEvent('paused'),
        pauseEvent('budget exhausted'),
      ],
    })
    const { view } = await followRun(url, RUN_ID, { quiet: true })
    expect(view.run?.status).toBe('paused')
    expect(view.pauseReason).toBe('budget exhausted')
  })

  it('reports a lost connection when the stream ends before the run settles', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: true },
      frames: [statusEvent('running'), { marker: 'ready', active: true }, 'end'],
    })
    const { view, lost } = await followRun(url, RUN_ID, { quiet: true })
    expect(lost).toBe(true)
    expect(view.run?.status).toBe('running')
  })

  it('stops when two heartbeats in a row say nobody drives a run still marked running', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: false },
      frames: [
        statusEvent('running'),
        { marker: 'ready', active: false },
        { marker: 'ping', active: false },
      ],
    })
    const { stalled, view } = await followRun(url, RUN_ID, { quiet: true })
    expect(stalled).toBe(true)
    expect(view.run?.status).toBe('running')
  })

  it('loadView reads the history and returns without waiting for the run', async () => {
    const url = await serve({
      snapshot: { status: 'running', active: true },
      frames: [statusEvent('queued'), statusEvent('running'), { marker: 'ready', active: true }],
    })
    const { view, active } = await loadView(url, RUN_ID)
    expect(view.run?.status).toBe('running')
    expect(active).toBe(true)
  })
})
