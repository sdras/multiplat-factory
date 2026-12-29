import { serve, type ServerType } from '@hono/node-server'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'pathe'
import { fileURLToPath } from 'node:url'
import {
  RunEventBus,
  SqliteRunStore,
  dbPath,
  ensureDir,
  mpfHome,
  type MpfConfig,
  type Run,
  type RunStore,
} from '@mpf/core'
import { runDoctor } from '@mpf/harness'
import {
  Orchestrator,
  fakeRegistry,
  realRegistry,
  type StageRunnerRegistry,
} from '@mpf/orchestrator'
import { createApp } from './app.ts'

export interface DaemonOptions {
  config: MpfConfig
  /** Data directory; defaults to mpfHome(). */
  dataDir?: string
  /** Real stage runners. Empty until the real pipeline lands. */
  registry?: StageRunnerRegistry
  store?: RunStore
  dashboardDir?: string
  version?: string
  /** Write and manage daemon.json (default true). Set false for ephemeral embedded CLI daemons. */
  writeInfo?: boolean
}

export interface Daemon {
  url: string
  port: number
  orchestrator: Orchestrator
  store: RunStore
  bus: RunEventBus
  close(): Promise<void>
}

export interface DaemonInfo {
  url: string
  pid: number
  startedAt: string
}

export function daemonInfoPath(dataDir = mpfHome()): string {
  return join(dataDir, 'daemon.json')
}

export function readDaemonInfo(dataDir = mpfHome()): DaemonInfo | undefined {
  const p = daemonInfoPath(dataDir)
  if (!existsSync(p)) return undefined
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as DaemonInfo
  } catch {
    return undefined
  }
}

/** True when a daemon answers on the recorded URL. */
export async function daemonAlive(info: DaemonInfo | undefined): Promise<boolean> {
  if (!info) return false
  try {
    const res = await fetch(`${info.url}/api/v1/health`, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

/** Locate a built dashboard next to this package (monorepo dev) or bundled with the CLI. */
export function defaultDashboardDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '..', '..', 'dashboard', '.output', 'public'),
    join(here, '..', 'dashboard'),
    join(here, 'dashboard'),
  ]
  return candidates.find((c) => existsSync(join(c, 'index.html')))
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const dataDir = opts.dataDir ?? opts.config.dataDir ?? mpfHome()
  ensureDir(dataDir)
  const manageInfo = opts.writeInfo !== false
  const ownsStore = !opts.store
  const store = opts.store ?? new SqliteRunStore(dbPath(dataDir))
  const bus = new RunEventBus(store)
  const real = opts.registry ?? realRegistry(opts.config)
  const realPipeline = Object.keys(real).length > 0
  const fake = fakeRegistry()
  const orchestrator = new Orchestrator({
    store,
    bus,
    config: opts.config,
    dataDir,
    registry: (run: Run) => (run.options.fake ? fake : real),
  })
  await orchestrator.reconcileInterrupted()
  const app = createApp({
    orchestrator,
    store,
    bus,
    config: opts.config,
    doctor: () => runDoctor(opts.config),
    realPipeline,
    availableStages: Object.keys(real),
    dashboardDir: opts.dashboardDir ?? defaultDashboardDir(),
    // The CLI passes its package.json version; an embedding without one (tests, demos) says so.
    version: opts.version ?? 'dev',
  })

  let server: ServerType
  try {
    server = await new Promise<ServerType>((resolve, reject) => {
      const s = serve(
        { fetch: app.fetch, port: opts.config.server.port, hostname: opts.config.server.host },
        () => {
          s.off('error', onError)
          resolve(s)
        },
      )
      const onError = (err: Error) => reject(err)
      s.once('error', onError)
    })
  } catch (err) {
    if (ownsStore) store.close()
    throw err
  }
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : opts.config.server.port
  const url = `http://${opts.config.server.host}:${port}`
  const infoPath = daemonInfoPath(dataDir)
  if (manageInfo) {
    writeFileSync(
      infoPath,
      JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
    )
  }

  let closed: Promise<void> | undefined
  const daemon: Daemon = {
    url,
    port,
    orchestrator,
    store,
    bus,
    close: () => {
      if (closed) return closed
      closed = (async () => {
        // Runs in flight are paused with the reason and their workers aborted before the store
        // closes, so nothing is left `running` with no process behind it.
        const paused = await orchestrator.shutdown().catch(() => [])
        // Let the open event streams carry the pause to whoever is watching before they are cut.
        if (paused.length) await new Promise((r) => setTimeout(r, 150))
        await closeServer()
      })()
      return closed
    },
  }
  return daemon

  function closeServer(): Promise<void> {
    return new Promise<void>((resolve) => {
      server.close(() => {
        if (manageInfo) {
          try {
            const current = readDaemonInfo(dataDir)
            if (current?.pid === process.pid && existsSync(infoPath)) unlinkSync(infoPath)
          } catch {
            /* ignore */
          }
        }
        if (ownsStore) {
          try {
            store.close()
          } catch {
            /* already closed */
          }
        }
        resolve()
      })
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
    })
  }
}
