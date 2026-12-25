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
    if (args.port) cfg.server.port = Number(args.port)
    if (args.host) cfg.server.host = args.host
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
    const stop = async () => {
      log.info('stopping…')
      await daemon.close()
      process.exit(0)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    await new Promise(() => {})
  },
})
