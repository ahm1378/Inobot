import { readFileSync } from 'node:fs'
import { createApp } from '../server.mjs'

const port = Number(process.env.ISOLATED_PORT || 26550)
const dataDir = process.env.DATA_DIR
const baseUrl = `http://127.0.0.1:${port}`

const forbiddenTargets = JSON.parse(process.env.FORBIDDEN_PROBE_PATHS || '[]')
const isolationChecks = forbiddenTargets.map((targetPath) => {
  try {
    readFileSync(targetPath, 'utf8')
    return { path: targetPath, blocked: false, code: 'UNEXPECTEDLY_READABLE' }
  } catch (err) {
    return { path: targetPath, blocked: err.code === 'ERR_ACCESS_DENIED', code: err.code }
  }
})

const app = createApp({
  DATA_DIR: dataDir,
  BASE_URL: baseUrl,
  MAX_USERS: '64',
  DAILY_LIVE_NETWORK: process.env.DAILY_LIVE_NETWORK || '0',
  ALLOW_TEST_INJECTION: '1',
})

app.server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    JSON.stringify({
      type: 'ISOLATED_AGENT_READY',
      baseUrl,
      isolationChecks,
    }) + '\n',
  )
})

process.on('SIGTERM', () => {
  app.server.close(() => {
    try {
      app.store.db.close()
    } catch {}
    process.exit(0)
  })
})
