import { defineCommand } from 'citty'
import { daemonAlive, defaultDashboardDir, readDaemonInfo, startDaemon } from '@mpf/server'
import { config, log } from './shared.ts'
import { cliVersion } from '../version.ts'

export const serveCommand = defineCommand({
  meta: { name: 'serve', description: 'Run the factory daemon (API + dashboard) until stopped' },
  args: {
    port: { type: 'string', description: 'Port (default from config, 4310)' },
    host: { type: 'string', description: 'Host (default 127.0.0.1)' },
  },
  async run({ args }) {
    const cfg = await config()
    if (args.port !== undefined) {
      const port = Number(args.port)
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        log.error(`invalid --port "${args.port}"; give a port number (e.g. --port 4310)`)
        process.exitCode = 1
        return
      }
      cfg.server.port = port
    }
    if (args.host) cfg.server.host = args.host
    // One daemon per data directory: `daemon.json` names a single daemon, so a second one would
    // take the CLI away from the first and remove the file when it stops.
    const running = readDaemonInfo(cfg.dataDir)
    if (running && (await daemonAlive(running))) {
      log.error(
        `a daemon is already running for ${cfg.dataDir} at ${running.url} (pid ${running.pid}); stop it first, or set MPF_HOME to serve another store`,
      )
      process.exitCode = 1
      return
    }
    let daemon
    try {
      daemon = await startDaemon({ config: cfg, version: cliVersion() })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') {
        const existing = readDaemonInfo(cfg.dataDir)
        const alive = await daemonAlive(existing)
        const target = `http://${cfg.server.host}:${cfg.server.port}`
        log.error(
          alive && existing
            ? `port ${cfg.server.port} is already in use (daemon running at ${existing.url}, pid ${existing.pid})`
            : `port ${cfg.server.port} is already in use at ${target}; pass --port to use another port`,
        )
        process.exitCode = 1
        return
      }
      throw err
    }
    const dash = defaultDashboardDir()
    log.success(`daemon listening at ${daemon.url}`)
    if (dash) log.info(`dashboard: ${daemon.url}`)
    else
      log.info(
        'dashboard not built here; `pnpm dev` serves it with hot reload on http://localhost:4311',
      )
    let stopping = false
    const stop = async () => {
      if (stopping) {
        log.warn('forced stop; runs that were in flight may be left marked running')
        process.exit(130)
      }
      stopping = true
      log.info('stopping… (waiting for runs in flight to pause; press Ctrl-C again to force)')
      await daemon.close()
      process.exit(0)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    await new Promise(() => {})
  },
})
