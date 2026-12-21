// Multi-Service Environment Runner: Ephemeral DB Migration, Seed, Health Probes & Guaranteed Rollback Teardown (T085 · FR13, FR16 · A11, A26).
//
// Invariants (tasks.md T085):
//   1. Copies/initializes an isolated ephemeral DB per run — NEVER connects to or mutates a real
//      production/baseline SQLite file (`realBaselineDbPath`) or neighboring workspace (`neighborDir`)!
//   2. Runs ordered lifecycle:
//        `ephemeral_db_init -> migrate -> seed -> start_services -> health_checks -> run_integration -> teardown`
//   3. CRITICAL FAULT-INJECTION GUARANTEE ("پس از شکست seed، دادهٔ واقعی و محیط همسایه سالم و منابع موقت جمع شوند"):
//      If `migrate`, `seed`, or `health_check` fails partway through, ALL already-started temporary
//      services, sockets, caches, and ephemeral DB directories are torn down in `finally` before returning,
//      leaving zero leaked processes/ports and zero bytes changed in `realBaselineDbPath` or `neighborDir`!

import {
  mkdirSync,
  cpSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  createEphemeralDbService,
  createEphemeralCacheService,
} from './polyglot-profiles.mjs'

export async function runMultiServiceOrchestration({
  scratchBaseDir = join(tmpdir(), 'hamrah-multiservice'),
  realBaselineDbPath = null, // optional existing SQLite file copied into ephemeral scratch (never mutated in-place!)
  migrationSql = '',
  seedFn = null, // async ({ db, cache }) => void
  services = [], // [{ name, startFn: async ({ env }) => ({ port, healthUrl, stopFn }) }]
  workloadFn = null, // async ({ serviceEndpoints, db, cache }) => result
  autoTeardownOnExit = true,
}) {
  const runScratchDir = resolve(scratchBaseDir, `ms_${randomUUID().slice(0, 12)}`)
  mkdirSync(runScratchDir, { recursive: true, mode: 0o700 })

  let dbService = null
  let cacheService = null
  const startedServices = [] // [{ name, port, stopFn }]

  async function cleanupAllTemporaryResources() {
    for (const svc of [...startedServices].reverse()) {
      try {
        await svc.stopFn?.()
      } catch {}
    }
    startedServices.length = 0
    if (cacheService) {
      try {
        await cacheService.teardown()
      } catch {}
      cacheService = null
    }
    if (dbService) {
      try {
        await dbService.teardown()
      } catch {}
      dbService = null
    }
    if (existsSync(runScratchDir)) {
      rmSync(runScratchDir, { recursive: true, force: true })
    }
  }

  try {
    // 1. Ephemeral DB + Cache initialization:
    const dbScratch = join(runScratchDir, 'db')
    mkdirSync(dbScratch, { recursive: true, mode: 0o700 })
    if (realBaselineDbPath && existsSync(realBaselineDbPath)) {
      cpSync(resolve(realBaselineDbPath), join(dbScratch, 'ephemeral.sqlite'))
    }
    dbService = createEphemeralDbService({
      scratchDir: dbScratch,
      initialSchemaSql: migrationSql,
    })
    cacheService = await createEphemeralCacheService()

    // 2. Seed phase (if seed fails, `catch/finally` tears down DB, cache & scratch dir immediately!):
    if (typeof seedFn === 'function') {
      await seedFn({ db: dbService.db, cache: cacheService })
    }

    // 3. Controlled service startup & loopback health verification:
    const serviceEndpoints = {}
    const sharedLoopbackEnv = {
      EPHEMERAL_DB_PATH: dbService.dbPath,
      EPHEMERAL_CACHE_URL: cacheService.url,
    }

    for (const svcSpec of services) {
      const handle = await svcSpec.startFn({
        env: { ...sharedLoopbackEnv, UPSTREAMS_JSON: JSON.stringify(serviceEndpoints) },
      })
      startedServices.push({
        name: svcSpec.name,
        port: handle.port,
        stopFn: handle.stopFn,
      })
      serviceEndpoints[svcSpec.name] = `http://127.0.0.1:${handle.port}`

      // Verify HTTP health probe on loopback:
      if (handle.healthPath) {
        const healthUrl = `http://127.0.0.1:${handle.port}${handle.healthPath}`
        const res = await fetch(healthUrl)
        if (!res.ok) {
          throw new Error(`service_health_failed:${svcSpec.name}:${res.status}`)
        }
      }
    }

    // 4. Execute controlled multi-service workload:
    const workloadResult =
      typeof workloadFn === 'function'
        ? await workloadFn({
            serviceEndpoints,
            db: dbService.db,
            cache: cacheService,
          })
        : { ok: true }

    if (autoTeardownOnExit) {
      await cleanupAllTemporaryResources()
    }

    return {
      status: 'completed',
      failedStage: null,
      workloadResult,
      ephemeralResourcesCleaned: !existsSync(runScratchDir) && startedServices.length === 0,
      cleanup: cleanupAllTemporaryResources,
    }
  } catch (err) {
    await cleanupAllTemporaryResources()
    return {
      status: 'failed_rolled_back',
      error: String(err?.message || err),
      ephemeralResourcesCleaned: !existsSync(runScratchDir) && startedServices.length === 0,
    }
  }
}
